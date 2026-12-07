import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeIcs } from './calendar.mjs';
import { isEventEligible, attendanceTransition, activeSeatCount } from './policy.mjs';
import { safeMediaName, mediaTypeFor, validMediaHeader, mediaFolderName } from './media.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'dist');
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, 'data');
const DB_PATH = path.join(DATA_DIR, 'agenda.sqlite');
const PORT = Number(process.env.PORT || 3000);
const APP_ORIGIN = process.env.APP_ORIGIN || '';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_MEDIA_BYTES = Math.max(1, Number(process.env.MAX_MEDIA_MB || 100)) * 1024 * 1024;
const MAX_MEDIA_CHUNK_BYTES = 4 * 1024 * 1024;
const UPLOAD_DIR = path.join(DATA_DIR, 'pending-media');
const COOKIE_NAME = 'agenda_session';
const TZ = 'Europe/Madrid';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');

const ROLE_DEFAULTS = {
  PRESIDENT: { viewEvents: true, manageEvents: false, approveAttendance: true, manageUsers: false, uploadMedia: true, linkDriveFolder: false },
  VP_INSTITUTIONAL: { viewEvents: true, manageEvents: false, approveAttendance: false, manageUsers: false, uploadMedia: true, linkDriveFolder: false },
  VP_COMMUNICATION: { viewEvents: true, manageEvents: false, approveAttendance: false, manageUsers: false, uploadMedia: true, linkDriveFolder: true },
  SECRETARY: { viewEvents: true, manageEvents: false, approveAttendance: false, manageUsers: false, uploadMedia: true, linkDriveFolder: false },
  TREASURER: { viewEvents: true, manageEvents: false, approveAttendance: false, manageUsers: false, uploadMedia: true, linkDriveFolder: false },
  BOARD_MEMBER: { viewEvents: true, manageEvents: false, approveAttendance: false, manageUsers: false, uploadMedia: true, linkDriveFolder: false },
  TECHNICAL: { viewEvents: true, manageEvents: false, approveAttendance: true, manageUsers: false, uploadMedia: true, linkDriveFolder: true },
  SYSTEM_ADMIN: { viewEvents: true, manageEvents: false, approveAttendance: true, manageUsers: true, uploadMedia: true, linkDriveFolder: true }
};

db.exec(`
  CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, role_key TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, password_salt TEXT, password_hash TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS role_permissions (
    role_key TEXT NOT NULL, permission TEXT NOT NULL, allowed INTEGER NOT NULL,
    PRIMARY KEY(role_key, permission)
  );
  CREATE TABLE IF NOT EXISTS member_permission_overrides (
    member_id TEXT NOT NULL REFERENCES members(id), permission TEXT NOT NULL, allowed INTEGER NOT NULL,
    PRIMARY KEY(member_id, permission)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id),
    expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, organizer TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL DEFAULT 'Institucional', description TEXT NOT NULL DEFAULT '', calendar_description TEXT NOT NULL DEFAULT '',
    start_date TEXT NOT NULL, start_time TEXT, end_date TEXT, end_time TEXT,
    all_day INTEGER NOT NULL DEFAULT 0, location TEXT NOT NULL DEFAULT '',
    event_url TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'CONFIRMED',
    visibility TEXT NOT NULL DEFAULT 'GENERAL', exportable INTEGER NOT NULL DEFAULT 1,
    max_seats INTEGER, eligible_groups TEXT NOT NULL DEFAULT '[]',
    eligible_member_ids TEXT NOT NULL DEFAULT '[]', primary_member_ids TEXT NOT NULL DEFAULT '[]',
    substitute_member_ids TEXT NOT NULL DEFAULT '[]', approval_required INTEGER NOT NULL DEFAULT 0,
    approver_role_keys TEXT NOT NULL DEFAULT '[]', approver_member_ids TEXT NOT NULL DEFAULT '[]',
    registration_deadline TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, cancelled_at TEXT
  );
  CREATE TABLE IF NOT EXISTS attendance (
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id), member_id TEXT NOT NULL REFERENCES members(id),
    status TEXT NOT NULL, requested_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    approved_by TEXT, attended_at TEXT, note TEXT NOT NULL DEFAULT '',
    UNIQUE(event_id, member_id)
  );
  CREATE TABLE IF NOT EXISTS drive_event_folders (
    event_id TEXT PRIMARY KEY REFERENCES events(id), drive_folder_id TEXT NOT NULL UNIQUE,
    folder_url TEXT NOT NULL, created_at TEXT NOT NULL, linked_by TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS media_files (
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id), drive_file_id TEXT NOT NULL UNIQUE,
    original_name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
    uploaded_by TEXT NOT NULL REFERENCES members(id), uploaded_at TEXT NOT NULL, upload_status TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS drive_upload_sessions (
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id), member_id TEXT NOT NULL REFERENCES members(id),
    original_name TEXT NOT NULL, extension TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
    received_bytes INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'UPLOADING',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT, action TEXT NOT NULL,
    entity_type TEXT NOT NULL, entity_id TEXT, details TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
  );
`);

if (!db.prepare('PRAGMA table_info(events)').all().some(column => column.name === 'calendar_description')) {
  db.exec("ALTER TABLE events ADD COLUMN calendar_description TEXT NOT NULL DEFAULT ''");
}
const staleUploads = db.prepare(`SELECT id FROM drive_upload_sessions WHERE status='UPLOADING' AND updated_at < ?`).all(new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString());
for (const upload of staleUploads) {
  if (/^[0-9a-f-]{36}$/i.test(upload.id)) fs.rmSync(path.join(UPLOAD_DIR, upload.id), { force: true });
  db.prepare('DELETE FROM drive_upload_sessions WHERE id=?').run(upload.id);
}

for (const [role, permissions] of Object.entries(ROLE_DEFAULTS)) {
  for (const [permission, allowed] of Object.entries(permissions)) {
    db.prepare(`INSERT OR IGNORE INTO role_permissions(role_key, permission, allowed) VALUES(?,?,?)`)
      .run(role, permission, allowed ? 1 : 0);
  }
}

function safeJson(value, fallback = []) {
  try { const parsed = JSON.parse(value || ''); return Array.isArray(parsed) ? parsed : fallback; }
  catch { return fallback; }
}
function jsonResponse(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function error(res, status, message, code = 'request_failed') {
  return jsonResponse(res, status, { ok: false, code, message });
}
function audit(actor, action, type, id, details = {}) {
  db.prepare(`INSERT INTO audit_log(actor_id, action, entity_type, entity_id, details, created_at) VALUES(?,?,?,?,?,?)`)
    .run(actor?.id || null, action, type, id || null, JSON.stringify(details), new Date().toISOString());
}
async function readBody(req, max = MAX_JSON_BYTES) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error('El archivo o formulario supera el límite configurado.'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); }
  catch { throw Object.assign(new Error('El contenido JSON no es válido.'), { status: 400 }); }
}
function cookies(req) {
  return Object.fromEntries(String(req.headers.cookie || '').split(';').map(v => v.trim()).filter(Boolean).map(v => {
    const i = v.indexOf('='); return [v.slice(0, i), decodeURIComponent(v.slice(i + 1) || '')];
  }));
}
function hashToken(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function passwordHash(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, salt, expected) {
  if (!salt || !expected) return false;
  const actual = Buffer.from(passwordHash(password, salt).hash, 'hex');
  const wanted = Buffer.from(expected, 'hex');
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}
function currentMember(req) {
  const token = cookies(req)[COOKIE_NAME];
  if (!token) return null;
  const row = db.prepare(`SELECT m.id,m.name,m.email,m.role_key,m.active,s.expires_at
    FROM sessions s JOIN members m ON m.id=s.member_id WHERE s.token_hash=?`).get(hashToken(token));
  if (!row || !row.active || row.expires_at < Date.now()) {
    if (row) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hashToken(token));
    return null;
  }
  return { id: row.id, name: row.name, email: row.email || '', roleKey: row.role_key };
}
function hasPermission(member, permission) {
  if (!member) return false;
  const override = db.prepare('SELECT allowed FROM member_permission_overrides WHERE member_id=? AND permission=?').get(member.id, permission);
  if (override) return Boolean(override.allowed);
  const role = db.prepare('SELECT allowed FROM role_permissions WHERE role_key=? AND permission=?').get(member.roleKey, permission);
  return Boolean(role?.allowed);
}
function isAdmin(member) { return hasPermission(member, 'manageUsers'); }
function requireAuth(req, res) {
  const member = currentMember(req);
  if (!member) { error(res, 401, 'Inicia sesión para continuar.', 'unauthenticated'); return null; }
  return member;
}
function requirePermission(req, res, permission) {
  const member = requireAuth(req, res);
  if (!member) return null;
  if (!hasPermission(member, permission)) { error(res, 403, 'No tienes permiso para realizar esta acción.', 'forbidden'); return null; }
  return member;
}
function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return APP_ORIGIN ? origin === APP_ORIGIN : origin === `https://${req.headers.host}`;
}
function parseIsoDate(value, label) {
  const date = String(value || '');
  const timestamp = Date.parse(date + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) throw Object.assign(new Error(label + ': use a valid date in YYYY-MM-DD format.'), { status: 400 });
  return date;
}
function parseTime(value) {
  if (value == null || value === '') return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value))) throw Object.assign(new Error('La hora debe tener formato HH:MM.'), { status: 400 });
  return value;
}
function parseLegacyTime(value) {
  if (value == null || String(value).trim() === '') return null;
  const match = String(value).trim().match(/^(\d{1,2}):([0-5]\d)(?::[0-5]\d)?$/);
  if (!match || Number(match[1]) > 23) throw Object.assign(new Error('La hoja contiene una hora no válida.'), { status: 400 });
  return `${String(match[1]).padStart(2, '0')}:${match[2]}`;
}
function validateEventInput(input, old = null) {
  const visibility = String(input.visibility ?? old?.visibility ?? 'GENERAL');
  const status = String(input.status ?? old?.status ?? 'CONFIRMED');
  if (!['GENERAL', 'RESTRICTED'].includes(visibility)) throw Object.assign(new Error('Event visibility is invalid.'), { status: 400 });
  if (!['CONFIRMED', 'PROPOSED', 'CANCELLED', 'FINISHED'].includes(status)) throw Object.assign(new Error('Event status is invalid.'), { status: 400 });
  const allowedGroups = new Set(['ALL_BOARD', 'EXECUTIVE_COMMITTEE', 'PRESIDENT', 'PRESIDENT_AND_VICEPRESIDENTS', 'VICEPRESIDENTS', 'VOCALIAS']);
  const list = (key, previous = []) => input[key] === undefined ? previous : [...new Set((Array.isArray(input[key]) ? input[key] : []).map(String).filter(Boolean))];
  const groups = list('eligibleGroups', safeJson(old?.eligible_groups));
  if (groups.some(group => !allowedGroups.has(group))) throw Object.assign(new Error('Event eligibility group is invalid.'), { status: 400 });
  const memberIds = [...new Set([...list('eligibleMemberIds', safeJson(old?.eligible_member_ids)), ...list('primaryMemberIds', safeJson(old?.primary_member_ids)), ...list('substituteMemberIds', safeJson(old?.substitute_member_ids)), ...list('approverMemberIds', safeJson(old?.approver_member_ids))])];
  for (const id of memberIds) if (!db.prepare('SELECT 1 FROM members WHERE id=? AND active=1').get(id)) throw Object.assign(new Error('An event references an inactive or unknown member.'), { status: 400 });
  const roles = list('approverRoleKeys', safeJson(old?.approver_role_keys));
  if (roles.some(role => !Object.hasOwn(ROLE_DEFAULTS, role))) throw Object.assign(new Error('Event approver role is invalid.'), { status: 400 });
  const url = String(input.url ?? old?.event_url ?? '').trim();
  if (url) { try { if (new URL(url).protocol !== 'https:') throw new Error(); } catch { throw Object.assign(new Error('Event URL must use HTTPS.'), { status: 400 }); } }
  const id = String(input.id ?? old?.id ?? '');
  if (id && !/^[A-Za-z0-9._-]{1,120}$/.test(id)) throw Object.assign(new Error('Event identifier is invalid.'), { status: 400 });
}
function eventFromRow(row) {
  return {
    id: row.id, title: row.title, organizer: row.organizer, type: row.event_type,
    description: row.description, calendarDescription: row.calendar_description || '', startDate: row.start_date, startTime: row.start_time,
    endDate: row.end_date, endTime: row.end_time, allDay: Boolean(row.all_day),
    location: row.location, url: row.event_url, status: row.status, visibility: row.visibility,
    exportable: Boolean(row.exportable), maxSeats: row.max_seats,
    eligibleGroups: safeJson(row.eligible_groups), eligibleMemberIds: safeJson(row.eligible_member_ids),
    primaryMemberIds: safeJson(row.primary_member_ids), substituteMemberIds: safeJson(row.substitute_member_ids),
    approvalRequired: Boolean(row.approval_required), approverRoleKeys: safeJson(row.approver_role_keys),
    approverMemberIds: safeJson(row.approver_member_ids), registrationDeadline: row.registration_deadline,
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at
  };
}
function attendanceFor(eventId) {
  return db.prepare(`SELECT a.id,a.event_id,a.member_id,a.status,a.requested_at,a.updated_at,a.approved_by,
      a.attended_at,a.note,m.name,m.role_key
    FROM attendance a JOIN members m ON m.id=a.member_id WHERE a.event_id=?`).all(eventId).map(r => ({
      id: r.id, eventId: r.event_id, memberId: r.member_id, status: r.status,
      requestedAt: r.requested_at, updatedAt: r.updated_at, approvedBy: r.approved_by,
      attendedAt: r.attended_at, note: r.note, memberName: r.name, roleKey: r.role_key
    }));
}
function allowedToAttend(event, member) {
  if (!event.eligibleGroups.length && !event.eligibleMemberIds.length && !event.primaryMemberIds.length && !event.substituteMemberIds.length) return false;
  const activeTitulares = event.primaryMemberIds.length
    ? db.prepare(`SELECT member_id FROM attendance WHERE event_id=? AND member_id IN (${event.primaryMemberIds.map(() => '?').join(',')}) AND status IN ('REQUESTED','CONFIRMED')`)
      .all(event.id, ...event.primaryMemberIds).map(row => row.member_id)
    : [];
  return isEventEligible(event, member, activeTitulares);
}
function canApprove(event, member) {
  return hasPermission(member, 'approveAttendance') &&
    (event.approverMemberIds.includes(member.id) || event.approverRoleKeys.includes(member.roleKey) || hasPermission(member, 'manageEvents'));
}
function canView(event, member) {
  return event.visibility !== 'RESTRICTED' || allowedToAttend(event, member) || hasPermission(member, 'manageEvents');
}
function canUpload(event, member) {
  const ownAttendance = db.prepare(`SELECT status FROM attendance WHERE event_id=? AND member_id=?`).get(event.id, member.id);
  return hasPermission(member, 'uploadMedia') && (allowedToAttend(event, member) || ['REQUESTED','CONFIRMED','ATTENDED'].includes(ownAttendance?.status));
}
function driveConfig() {
  const webhook = process.env.DRIVE_N8N_WEBHOOK_URL;
  const token = process.env.DRIVE_N8N_WEBHOOK_TOKEN;
  const rootFolderId = process.env.DRIVE_ROOT_FOLDER_ID;
  if (!webhook || !token || !rootFolderId) throw Object.assign(new Error('La integración institucional de Drive aún no está configurada.'), { status: 503, code: 'drive_not_configured' });
  const parsed = new URL(webhook);
  if ((parsed.protocol !== 'https:' && parsed.hostname !== 'localhost') || parsed.username || parsed.password) throw Object.assign(new Error('El endpoint de Drive debe usar HTTPS y no incluir credenciales en la URL.'), { status: 503, code: 'drive_not_secure' });
  return { webhook: parsed.toString(), token, rootFolderId };
}
async function callDrive(action, { body, headers = {}, signal } = {}) {
  const cfg = driveConfig();
  const response = await fetch(cfg.webhook, {
    method: 'POST', headers: { Authorization: `Bearer ${cfg.token}`, 'X-Agenda-Drive-Action': action, ...headers },
    body, signal: signal || AbortSignal.timeout(120000), ...(body instanceof fs.ReadStream ? { duplex: 'half' } : {})
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    const storageFull = payload.code === 'storage_full' || payload.reason === 'storageQuotaExceeded';
    throw Object.assign(new Error(storageFull ? 'Google Drive no tiene espacio disponible para guardar este archivo.' : (payload.message || `Drive devolvió HTTP ${response.status}.`)), { status: storageFull ? 507 : 502, code: storageFull ? 'storage_full' : 'drive_operation_failed' });
  }
  return payload;
}
function mediaSignature(filePath, extension) {
  const fd = fs.openSync(filePath, 'r'); const header = Buffer.alloc(32);
  try { fs.readSync(fd, header, 0, header.length, 0); } finally { fs.closeSync(fd); }
  return validMediaHeader(header, extension);
}
const driveFolderLocks = new Map();
async function ensureEventDriveFolder(event, actor) {
  const found = db.prepare('SELECT * FROM drive_event_folders WHERE event_id=?').get(event.id);
  if (found) return found;
  if (driveFolderLocks.has(event.id)) return await driveFolderLocks.get(event.id);
  const pending = (async () => {
    const existing = db.prepare('SELECT * FROM drive_event_folders WHERE event_id=?').get(event.id);
    if (existing) return existing;
    const cfg = driveConfig();
    const folder = await callDrive('ensure-event-folder', { body: JSON.stringify({
      rootFolderId: cfg.rootFolderId, eventId: event.id, title: event.title, startDate: event.startDate,
      folderName: mediaFolderName(event.startDate, event.title)
    }), headers: { 'Content-Type': 'application/json' } });
    if (!folder.folderId || !folder.folderUrl) throw Object.assign(new Error('Drive no confirmó la carpeta del evento.'), { status: 502, code: 'drive_folder_invalid_response' });
    const createdAt = folder.createdAt || new Date().toISOString();
    try {
      db.prepare(`INSERT INTO drive_event_folders(event_id,drive_folder_id,folder_url,created_at,linked_by) VALUES(?,?,?,?,?)`)
        .run(event.id, String(folder.folderId), String(folder.folderUrl), createdAt, actor.id);
    } catch (e) {
      const winner = db.prepare('SELECT * FROM drive_event_folders WHERE event_id=?').get(event.id);
      if (!winner) throw e;
      return winner;
    }
    audit(actor, 'drive_event_folder_created', 'event', event.id, { driveFolderId: String(folder.folderId) });
    return db.prepare('SELECT * FROM drive_event_folders WHERE event_id=?').get(event.id);
  })();
  driveFolderLocks.set(event.id, pending);
  try { return await pending; } finally { driveFolderLocks.delete(event.id); }
}
function normalizeEventInput(input, actor, old = null) {
  const title = String(input.title ?? old?.title ?? '').trim();
  if (!title || title.length > 200) throw Object.assign(new Error('El título es obligatorio y no puede superar 200 caracteres.'), { status: 400 });
  const startDate = parseIsoDate(input.startDate ?? old?.startDate, 'Fecha de inicio');
  const endDate = input.endDate ? parseIsoDate(input.endDate, 'Fecha de fin') : (input.endDate === null ? null : old?.endDate || startDate);
  if (endDate && endDate < startDate) throw Object.assign(new Error('La fecha de fin no puede ser anterior a la de inicio.'), { status: 400 });
  const maxSeats = input.maxSeats === '' || input.maxSeats == null ? null : Number(input.maxSeats);
  const visibility = String(input.visibility ?? old?.visibility ?? 'GENERAL');
  if (maxSeats !== null && (!Number.isInteger(maxSeats) || maxSeats < 1 || maxSeats > 500)) throw Object.assign(new Error('El límite de plazas debe ser un número entre 1 y 500.'), { status: 400 });
  const arr = (key, previous = []) => input[key] === undefined ? previous : [...new Set((Array.isArray(input[key]) ? input[key] : []).map(String).filter(Boolean))];
  return {
    id: old?.id || String(input.id || crypto.randomUUID()), title,
    organizer: String(input.organizer ?? old?.organizer ?? '').slice(0, 200),
    event_type: String(input.type ?? old?.event_type ?? 'Institucional').slice(0, 80),
    description: String(input.description ?? old?.description ?? '').slice(0, 5000),
    calendar_description: String(input.calendarDescription ?? old?.calendar_description ?? '').slice(0, 2000),
    start_date: startDate, start_time: parseTime(input.startTime ?? old?.start_time),
    end_date: endDate || startDate, end_time: parseTime(input.endTime ?? old?.end_time),
    all_day: (input.allDay ?? Boolean(old?.all_day)) ? 1 : 0,
    location: String(input.location ?? old?.location ?? '').slice(0, 500),
    event_url: String(input.url ?? old?.event_url ?? ''),
    status: String(input.status ?? old?.status ?? 'CONFIRMED'),
    visibility,
    exportable: (input.exportable ?? Boolean(old?.exportable ?? (visibility !== 'RESTRICTED'))) ? 1 : 0,
    max_seats: maxSeats,
    eligible_groups: JSON.stringify(arr('eligibleGroups', safeJson(old?.eligible_groups))),
    eligible_member_ids: JSON.stringify(arr('eligibleMemberIds', safeJson(old?.eligible_member_ids))),
    primary_member_ids: JSON.stringify(arr('primaryMemberIds', safeJson(old?.primary_member_ids))),
    substitute_member_ids: JSON.stringify(arr('substituteMemberIds', safeJson(old?.substitute_member_ids))),
    approval_required: (input.approvalRequired ?? Boolean(old?.approval_required)) ? 1 : 0,
    approver_role_keys: JSON.stringify(arr('approverRoleKeys', safeJson(old?.approver_role_keys))),
    approver_member_ids: JSON.stringify(arr('approverMemberIds', safeJson(old?.approver_member_ids))),
    registration_deadline: input.registrationDeadline ?? old?.registration_deadline ?? null,
    created_by: old?.created_by || actor.id,
    created_at: old?.created_at || new Date().toISOString(), updated_at: new Date().toISOString(),
    cancelled_at: input.status === 'CANCELLED' ? new Date().toISOString() : old?.cancelled_at || null
  };
}
function saveEvent(row) {
  db.prepare(`INSERT INTO events(id,title,organizer,event_type,description,calendar_description,start_date,start_time,end_date,end_time,all_day,location,event_url,status,visibility,exportable,max_seats,eligible_groups,eligible_member_ids,primary_member_ids,substitute_member_ids,approval_required,approver_role_keys,approver_member_ids,registration_deadline,created_by,created_at,updated_at,cancelled_at)
  VALUES(@id,@title,@organizer,@event_type,@description,@calendar_description,@start_date,@start_time,@end_date,@end_time,@all_day,@location,@event_url,@status,@visibility,@exportable,@max_seats,@eligible_groups,@eligible_member_ids,@primary_member_ids,@substitute_member_ids,@approval_required,@approver_role_keys,@approver_member_ids,@registration_deadline,@created_by,@created_at,@updated_at,@cancelled_at)
  ON CONFLICT(id) DO UPDATE SET title=excluded.title,organizer=excluded.organizer,event_type=excluded.event_type,description=excluded.description,calendar_description=excluded.calendar_description,start_date=excluded.start_date,start_time=excluded.start_time,end_date=excluded.end_date,end_time=excluded.end_time,all_day=excluded.all_day,location=excluded.location,event_url=excluded.event_url,status=excluded.status,visibility=excluded.visibility,exportable=excluded.exportable,max_seats=excluded.max_seats,eligible_groups=excluded.eligible_groups,eligible_member_ids=excluded.eligible_member_ids,primary_member_ids=excluded.primary_member_ids,substitute_member_ids=excluded.substitute_member_ids,approval_required=excluded.approval_required,approver_role_keys=excluded.approver_role_keys,approver_member_ids=excluded.approver_member_ids,registration_deadline=excluded.registration_deadline,updated_at=excluded.updated_at,cancelled_at=excluded.cancelled_at`).run(row);
}
function upsertMember(row) {
  const role = mapRole(row.cargo || row.role_key);
  db.prepare(`INSERT INTO members(id,name,email,role_key,active) VALUES(?,?,?,?,1)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,email=COALESCE(NULLIF(excluded.email,''),members.email),role_key=excluded.role_key,active=1`)
    .run(String(row.id_integrante || row.id || '').trim(), String(row.nombre_apellidos || row.name || '').trim(), String(row.email_acceso || row.email || '').trim() || null, role);
}
function mapRole(value) {
  const v = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (v.includes('instituc')) return 'VP_INSTITUTIONAL';
  if (v.includes('comunic')) return 'VP_COMMUNICATION';
  if (v.includes('president')) return 'PRESIDENT';
  if (v.includes('secretar')) return 'SECRETARY';
  if (v.includes('tesorer')) return 'TREASURER';
  if (v.includes('tecnic')) return 'TECHNICAL';
  return 'BOARD_MEMBER';
}

function ensureConfiguredTechnicalMember() {
  const id = process.env.TECHNICAL_MEMBER_ID?.trim();
  const name = process.env.TECHNICAL_MEMBER_NAME?.trim();
  if (!id || !name) return;
  const existing = db.prepare('SELECT id FROM members WHERE id=?').get(id);
  if (existing) {
    db.prepare("UPDATE members SET name=?,role_key='TECHNICAL',active=1,updated_at=? WHERE id=?")
      .run(name, new Date().toISOString(), id);
  } else {
    upsertMember({ id_integrante: id, nombre_apellidos: name, cargo: 'Técnica' });
  }
}

function applyEventManagerOverrides() {
  const allowed = new Set(String(process.env.EVENT_MANAGER_MEMBER_IDS || '').split(',').map(id => id.trim()).filter(Boolean));
  for (const { id } of db.prepare('SELECT id FROM members WHERE active=1').all()) {
    db.prepare(`INSERT INTO member_permission_overrides(member_id,permission,allowed) VALUES(?,'manageEvents',?)
      ON CONFLICT(member_id,permission) DO UPDATE SET allowed=excluded.allowed`).run(id, allowed.has(id) ? 1 : 0);
  }
}

function defaultRoleAccess() { const adminEmail = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase(); const adminPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD; const adminId = process.env.BOOTSTRAP_ADMIN_ID || 'ADMIN-001'; const adminName = process.env.BOOTSTRAP_ADMIN_NAME || 'Administración de Agenda'; const resetId = process.env.BOOTSTRAP_ADMIN_RESET?.trim(); const resetAlreadyApplied = resetId && db.prepare("SELECT 1 FROM audit_log WHERE action='bootstrap_admin_reset' AND entity_id=? AND details=?").get(adminId, JSON.stringify({ resetId })); const forceReset = Boolean(resetId && !resetAlreadyApplied); const hasCredentials = db.prepare('SELECT COUNT(*) AS n FROM members WHERE password_hash IS NOT NULL').get().n > 0; if (!adminEmail || !adminPassword || (hasCredentials && !forceReset)) return; if (adminPassword.length < 14 || adminPassword.length > 200) { console.error('Bootstrap administrator password must contain 14 to 200 characters.'); return; } const { salt, hash } = passwordHash(adminPassword); const now = new Date().toISOString(); db.prepare(`INSERT INTO members(id,name,email,role_key,active,password_salt,password_hash,updated_at) VALUES(?,?,?,?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET role_key='SYSTEM_ADMIN',password_salt=excluded.password_salt,password_hash=excluded.password_hash,active=1,updated_at=excluded.updated_at`).run(adminId, adminName, adminEmail, 'SYSTEM_ADMIN', salt, hash, now); if (forceReset) db.prepare(`INSERT INTO audit_log(actor_id,action,entity_type,entity_id,details,created_at) VALUES(NULL,'bootstrap_admin_reset','member',?,?,?)`).run(adminId, JSON.stringify({ resetId }), now); }

const loginAttempts = new Map();
function loginAllowed(ip) {
  const now = Date.now(); const row = loginAttempts.get(ip);
  if (!row || now - row.start > 15 * 60 * 1000) { loginAttempts.set(ip, { start: now, count: 0 }); return true; }
  return row.count < 8;
}
function noteLoginFailure(ip) {
  const now = Date.now(); const row = loginAttempts.get(ip) || { start: now, count: 0 };
  if (now - row.start > 15 * 60 * 1000) { row.start = now; row.count = 0; }
  row.count++; loginAttempts.set(ip, row);
}

async function handleApi(req, res, url) {
  if (!checkOrigin(req)) return error(res, 403, 'Origen no permitido.', 'origin_rejected');
  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    const ip = req.socket.remoteAddress || 'unknown';
    if (!loginAllowed(ip)) return error(res, 429, 'Demasiados intentos. Espera 15 minutos.', 'rate_limited');
    const body = await readJson(req);
    const member = db.prepare('SELECT * FROM members WHERE id=? AND active=1').get(String(body.memberId || '').trim());
    if (!member || !verifyPassword(String(body.password || ''), member.password_salt, member.password_hash)) {
      noteLoginFailure(ip); return error(res, 401, 'Identificador o contraseña incorrectos.', 'invalid_credentials');
    }
    loginAttempts.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url');
    const expires = Date.now() + SESSION_TTL_MS;
    db.prepare('INSERT INTO sessions(token_hash,member_id,expires_at) VALUES(?,?,?)').run(hashToken(token), member.id, expires);
    audit(member, 'login', 'session', null);
    return jsonResponse(res, 200, { ok: true, member: { id: member.id, name: member.name, roleKey: member.role_key } }, {
      'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    const token = cookies(req)[COOKIE_NAME]; if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hashToken(token));
    return jsonResponse(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0` });
  }
  if (req.method === 'GET' && url.pathname === '/api/auth/session') {
    const member = currentMember(req);
    if (!member) return jsonResponse(res, 200, { ok: true, authenticated: false });
    return jsonResponse(res, 200, { ok: true, authenticated: true, member, permissions: Object.fromEntries(Object.keys(ROLE_DEFAULTS.PRESIDENT).map(p => [p, hasPermission(member, p)])) });
  }
  const member = requireAuth(req, res); if (!member) return;

  if (req.method === 'GET' && url.pathname === '/api/team') {
    if (!isAdmin(member)) return error(res, 403, 'Solo administración puede consultar y gestionar los accesos.', 'forbidden');
    const members = db.prepare('SELECT id,name,email,role_key,active,(password_hash IS NOT NULL) AS hasCredentials FROM members ORDER BY name').all()
      .map(row => ({ ...row, permissions: Object.fromEntries(Object.keys(ROLE_DEFAULTS.PRESIDENT).map(permission => [permission, hasPermission({ id: row.id, roleKey: row.role_key }, permission)])) }));
    return jsonResponse(res, 200, { ok: true, members });
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/import-legacy') {
    if (!isAdmin(member)) return error(res, 403, 'Solo administración puede importar datos.', 'forbidden');
    const legacyUrl = process.env.LEGACY_N8N_DATA_URL;
    if (!legacyUrl) return error(res, 503, 'Configura LEGACY_N8N_DATA_URL para importar el Google Sheet actual.', 'legacy_import_not_configured');
    const response = await fetch(legacyUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) return error(res, 502, `La lectura histórica respondió HTTP ${response.status}.`, 'legacy_import_failed');
    const payload = await response.json();
    const backupName = `legacy-import-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    fs.writeFileSync(path.join(DATA_DIR, backupName), JSON.stringify(payload, null, 2), { flag: 'wx', mode: 0o600 });
    const tx = db.prepare('BEGIN IMMEDIATE'); tx.run();
    try {
      for (const row of payload.equipo || []) if (row.id_integrante) upsertMember(row);
      ensureConfiguredTechnicalMember();
      for (const row of payload.eventos || []) if (row.id_evento) {
        const old = db.prepare('SELECT * FROM events WHERE id=?').get(String(row.id_evento));
        const normalized = normalizeEventInput({ id: row.id_evento, title: row.titulo, organizer: row.organizador,
          type: row.tipo_evento, startDate: row.fecha_inicio, startTime: parseLegacyTime(row.hora_inicio),
          endDate: row.fecha_fin, endTime: parseLegacyTime(row.hora_fin), location: row.lugar, url: row.enlace_evento,
          maxSeats: row.plazas_representacion, status: String(row.estado || '').toUpperCase() === 'CANCELADO' ? 'CANCELLED' : 'CONFIRMED',
          description: row.observaciones, eligibleGroups: [] }, member, old);
        saveEvent(normalized);
      }
      for (const row of payload.respuestas || []) if (row.id_evento && row.id_integrante && db.prepare('SELECT 1 FROM events WHERE id=?').get(String(row.id_evento)) && db.prepare('SELECT 1 FROM members WHERE id=?').get(String(row.id_integrante))) {
        const status = String(row.respuesta || '').toLowerCase().includes('voy') ? 'CONFIRMED' : 'CANCELLED';
        db.prepare(`INSERT INTO attendance(id,event_id,member_id,status,requested_at,updated_at,note)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(event_id,member_id) DO NOTHING`).run(crypto.randomUUID(), String(row.id_evento), String(row.id_integrante), status,
          String(row.fecha_respuesta || new Date().toISOString()), new Date().toISOString(), String(row.observaciones || ''));
      }
      applyEventManagerOverrides();
      db.exec('COMMIT'); audit(member, 'import_legacy', 'database', null, { events: (payload.eventos || []).length, members: (payload.equipo || []).length });
      return jsonResponse(res, 200, { ok: true, backupFile: backupName, imported: { events: (payload.eventos || []).length, members: (payload.equipo || []).length, attendance: (payload.respuestas || []).length } });
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  if (req.method === 'POST' && url.pathname.match(/^\/api\/admin\/members\/[^/]+\/credentials$/)) {
    if (!isAdmin(member)) return error(res, 403, 'Solo administración puede gestionar credenciales.', 'forbidden');
    const id = decodeURIComponent(url.pathname.split('/')[4]); const body = await readJson(req);
    const password = String(body.password || '');
    if (password.length < 14 || password.length > 200) return error(res, 400, 'La contraseña temporal debe tener al menos 14 caracteres.', 'weak_password');
    const target = db.prepare('SELECT id,role_key FROM members WHERE id=? AND active=1').get(id);
    if (!target) return error(res, 404, 'No se encontró la integrante.', 'member_not_found');
    if (target.role_key === 'SYSTEM_ADMIN') return error(res, 403, 'La cuenta de administración del sistema está protegida.', 'protected_system_admin'); const { salt, hash } = passwordHash(password);
    db.prepare('UPDATE members SET password_salt=?,password_hash=?,updated_at=? WHERE id=?').run(salt, hash, new Date().toISOString(), id);
    db.prepare('DELETE FROM sessions WHERE member_id=?').run(id);
    audit(member, 'set_credentials', 'member', id);
    return jsonResponse(res, 200, { ok: true });
  }
  if (req.method === 'PUT' && url.pathname.match(/^\/api\/admin\/members\/[^/]+$/)) {
    if (!isAdmin(member)) return error(res, 403, 'Solo administración puede cambiar roles.', 'forbidden');
    const id = decodeURIComponent(url.pathname.split('/')[4]); const body = await readJson(req);
    if (!Object.hasOwn(ROLE_DEFAULTS, body.roleKey) || body.roleKey === 'SYSTEM_ADMIN') return error(res, 400, 'El rol seleccionado no es válido.', 'invalid_role');
    const target = db.prepare('SELECT role_key FROM members WHERE id=?').get(id); if (!target) return error(res, 404, 'No se encontró la integrante.', 'member_not_found'); if (target.role_key === 'SYSTEM_ADMIN') return error(res, 403, 'La cuenta de administración del sistema está protegida.', 'protected_system_admin'); const active = body.active === false ? 0 : 1;
    db.prepare('UPDATE members SET role_key=?,active=?,updated_at=? WHERE id=?').run(body.roleKey, active, new Date().toISOString(), id);
    
    db.prepare('DELETE FROM sessions WHERE member_id=?').run(id);
    audit(member, 'update_member_role', 'member', id, { roleKey: body.roleKey, active: Boolean(active) });
    return jsonResponse(res, 200, { ok: true });
  }
  if (req.method === 'PUT' && url.pathname === '/api/admin/role-permissions') {
    if (!isAdmin(member)) return error(res, 403, 'Solo administración puede configurar permisos.', 'forbidden');
    const body = await readJson(req);
    if (!Object.hasOwn(ROLE_DEFAULTS, body.roleKey) || !Object.hasOwn(ROLE_DEFAULTS[body.roleKey], body.permission) || typeof body.allowed !== 'boolean') return error(res, 400, 'La configuración de permiso no es válida.', 'invalid_permission');
    db.prepare(`INSERT INTO role_permissions(role_key,permission,allowed) VALUES(?,?,?) ON CONFLICT(role_key,permission) DO UPDATE SET allowed=excluded.allowed`).run(body.roleKey, body.permission, body.allowed ? 1 : 0);
    audit(member, 'set_role_permission', 'role', body.roleKey, { permission: body.permission, allowed: body.allowed });
    return jsonResponse(res, 200, { ok: true });
  }
  if (req.method === 'PUT' && url.pathname === '/api/admin/member-permissions') {
    if (!isAdmin(member)) return error(res, 403, 'Solo administración puede configurar permisos individuales.', 'forbidden');
    const body = await readJson(req);
    const target = db.prepare('SELECT role_key FROM members WHERE id=?').get(body.memberId); if (!target || !Object.keys(ROLE_DEFAULTS.PRESIDENT).includes(body.permission) || typeof body.allowed !== 'boolean') return error(res, 400, 'La configuración individual no es válida.', 'invalid_permission'); if (target.role_key === 'SYSTEM_ADMIN') return error(res, 403, 'La cuenta de administración del sistema está protegida.', 'protected_system_admin');
    db.prepare(`INSERT INTO member_permission_overrides(member_id,permission,allowed) VALUES(?,?,?) ON CONFLICT(member_id,permission) DO UPDATE SET allowed=excluded.allowed`).run(body.memberId, body.permission, body.allowed ? 1 : 0);
    audit(member, 'set_member_permission', 'member', body.memberId, { permission: body.permission, allowed: body.allowed });
    return jsonResponse(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    const rows = db.prepare('SELECT * FROM events ORDER BY start_date,start_time').all().map(eventFromRow).filter(ev => canView(ev, member));
    return jsonResponse(res, 200, { ok: true, events: rows.map(ev => {
      const attendance = attendanceFor(ev.id);
      const canManage = hasPermission(member, 'manageEvents');
      const canApproveAttendance = canApprove(ev, member);
      const canAttend = allowedToAttend(ev, member);
      const titularPresident = ev.primaryMemberIds.some(id => db.prepare('SELECT 1 FROM members WHERE id=? AND role_key=?').get(id, 'PRESIDENT'));
      return {
        ...ev,
        eligibleMemberIds: canManage ? ev.eligibleMemberIds : [],
        primaryMemberIds: canManage ? ev.primaryMemberIds : [],
        substituteMemberIds: canManage ? ev.substituteMemberIds : [],
        approverMemberIds: canManage ? ev.approverMemberIds : [],
        canAttend,
        attendanceMessage: canAttend ? 'Puedes asistir a este evento.' : titularPresident ? 'Evento reservado a la presidenta; podrá asistir una sustituta autorizada si ella no puede.' : 'Evento reservado a las personas autorizadas.',
        canUploadMedia: ev.status !== 'CANCELLED' && canUpload(ev, member),
        canManage,
        canApprove: canApproveAttendance,
        attendanceCount: activeSeatCount(attendance.map(item => item.status)),
        attendance: attendance.filter(item => canManage || canApproveAttendance || item.memberId === member.id)
      };
    }) });
  }
  if (req.method === 'GET' && url.pathname === '/api/events/eligible-members') {
    if (!hasPermission(member, 'manageEvents')) return error(res, 403, 'No tienes permiso para configurar eventos.', 'forbidden');
    const members = db.prepare('SELECT id,name,role_key FROM members WHERE active=1 ORDER BY name').all()
      .map(row => ({ id: row.id, name: row.name, roleKey: row.role_key }));
    return jsonResponse(res, 200, { ok: true, members });
  }
  if (req.method === 'POST' && url.pathname === '/api/events') {
    if (!hasPermission(member, 'manageEvents')) return error(res, 403, 'No tienes permiso para crear eventos.', 'forbidden');
    const body = await readJson(req); validateEventInput(body); const row = normalizeEventInput(body, member);
    saveEvent(row); audit(member, 'create_event', 'event', row.id);
    return jsonResponse(res, 201, { ok: true, event: eventFromRow(db.prepare('SELECT * FROM events WHERE id=?').get(row.id)) });
  }
  const mediaCollection = url.pathname.match(/^\/api\/events\/([^/]+)\/media$/);
  if (mediaCollection) {
    const eventId = decodeURIComponent(mediaCollection[1]);
    const row = db.prepare('SELECT * FROM events WHERE id=?').get(eventId);
    if (!row) return error(res, 404, 'No se encontró el evento.', 'event_not_found');
    const event = eventFromRow(row);
    if (!canView(event, member)) return error(res, 404, 'No se encontró el evento.', 'event_not_found');
    if (req.method === 'GET') {
      if (!canUpload(event, member) && !hasPermission(member, 'manageEvents') && !hasPermission(member, 'linkDriveFolder')) return error(res, 403, 'No tienes autorización para consultar el material de este evento.', 'media_view_forbidden');
      const files = db.prepare(`SELECT id,original_name,mime_type,size_bytes,uploaded_at,upload_status FROM media_files WHERE event_id=? AND upload_status='STORED' ORDER BY uploaded_at DESC`).all(eventId);
      const pending = canUpload(event, member) ? db.prepare(`SELECT id,original_name,size_bytes,received_bytes FROM drive_upload_sessions WHERE event_id=? AND member_id=? AND status='UPLOADING' ORDER BY created_at`).all(eventId, member.id) : [];
      return jsonResponse(res, 200, { ok: true, files, pending, canUpload: event.status !== 'CANCELLED' && canUpload(event, member), canLinkFolder: hasPermission(member, 'linkDriveFolder') });
    }
    if (req.method === 'POST') {
      if (event.status === 'CANCELLED' || !canUpload(event, member)) return error(res, 403, 'No tienes autorización para subir material de este evento.', 'media_upload_forbidden');
      const body = await readJson(req);
      const originalName = safeMediaName(body.name);
      let mediaType;
      try { mediaType = mediaTypeFor(originalName, String(body.type || '').toLowerCase()); }
      catch (e) { return error(res, e.status || 415, e.message, 'unsupported_media_type'); }
      const { extension, mimeType } = mediaType;
      const size = Number(body.size);
      if (!Number.isSafeInteger(size) || size < 12 || size > MAX_MEDIA_BYTES) return error(res, 413, `El archivo supera el límite configurado (${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)} MB) o no es válido.`, 'media_size_invalid');
      const id = crypto.randomUUID(); const now = new Date().toISOString();
      db.prepare(`INSERT INTO drive_upload_sessions(id,event_id,member_id,original_name,extension,mime_type,size_bytes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(id, eventId, member.id, originalName, extension, mimeType, size, now, now);
      fs.closeSync(fs.openSync(path.join(UPLOAD_DIR, id), 'wx'));
      audit(member, 'media_upload_started', 'event', eventId, { uploadId: id, size });
      return jsonResponse(res, 201, { ok: true, uploadId: id, chunkBytes: MAX_MEDIA_CHUNK_BYTES });
    }
  }
  const mediaChunk = url.pathname.match(/^\/api\/events\/([^/]+)\/media\/uploads\/([^/]+)$/);
  if (mediaChunk && req.method === 'GET') {
    const eventId = decodeURIComponent(mediaChunk[1]); const uploadId = decodeURIComponent(mediaChunk[2]);
    const session = db.prepare(`SELECT received_bytes,size_bytes FROM drive_upload_sessions WHERE id=? AND event_id=? AND member_id=? AND status='UPLOADING'`).get(uploadId, eventId, member.id);
    if (!session) return error(res, 404, 'No se encontró esta subida.', 'upload_not_found');
    const eventRow = db.prepare('SELECT * FROM events WHERE id=?').get(eventId);
    if (!eventRow || !canUpload(eventFromRow(eventRow), member)) return error(res, 403, 'Ya no tienes autorización para continuar la subida.', 'media_upload_forbidden');
    return jsonResponse(res, 200, { ok: true, receivedBytes: session.received_bytes, sizeBytes: session.size_bytes });
  }
  if (mediaChunk && req.method === 'PUT') {
    const eventId = decodeURIComponent(mediaChunk[1]); const uploadId = decodeURIComponent(mediaChunk[2]);
    const eventRow = db.prepare('SELECT * FROM events WHERE id=?').get(eventId);
    const session = db.prepare(`SELECT * FROM drive_upload_sessions WHERE id=? AND event_id=? AND member_id=? AND status='UPLOADING'`).get(uploadId, eventId, member.id);
    if (!eventRow || !session) return error(res, 404, 'No se encontró esta subida.', 'upload_not_found');
    const event = eventFromRow(eventRow);
    if (event.status === 'CANCELLED' || !canUpload(event, member)) return error(res, 403, 'Ya no tienes autorización para subir material de este evento.', 'media_upload_forbidden');
    const match = String(req.headers['content-range'] || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    if (!match) return error(res, 400, 'Falta un Content-Range válido.', 'invalid_chunk_range');
    const start = Number(match[1]), end = Number(match[2]), total = Number(match[3]);
    if (start > session.received_bytes || total !== session.size_bytes || end < start || end - start + 1 > MAX_MEDIA_CHUNK_BYTES) return error(res, 409, 'El fragmento no coincide con el progreso guardado. Reintenta desde el último fragmento confirmado.', 'chunk_offset_mismatch');
    const chunk = await readBody(req, MAX_MEDIA_CHUNK_BYTES);
    if (chunk.length !== end - start + 1) return error(res, 400, 'El tamaño del fragmento no coincide con Content-Range.', 'chunk_size_mismatch');
    const uploadPath = path.join(UPLOAD_DIR, uploadId);
    const currentSize = fs.statSync(uploadPath).size;
    if (start < session.received_bytes) {
      const fd = fs.openSync(uploadPath, 'r'); const previous = Buffer.alloc(chunk.length);
      try { fs.readSync(fd, previous, 0, previous.length, start); } finally { fs.closeSync(fd); }
      if (!previous.equals(chunk)) return error(res, 409, 'El fragmento repetido no coincide con el contenido guardado.', 'chunk_retry_conflict');
    } else if (currentSize === end + 1 && start === session.received_bytes) {
      const fd = fs.openSync(uploadPath, 'r'); const previous = Buffer.alloc(chunk.length);
      try { fs.readSync(fd, previous, 0, previous.length, start); } finally { fs.closeSync(fd); }
      if (!previous.equals(chunk)) return error(res, 409, 'El fragmento repetido no coincide con el contenido guardado.', 'chunk_retry_conflict');
    } else if (currentSize === start) fs.appendFileSync(uploadPath, chunk, { flag: 'a' });
    else return error(res, 409, 'La subida necesita reanudarse desde el último fragmento confirmado.', 'chunk_offset_mismatch');
    const received = Math.max(session.received_bytes, start + chunk.length); const now = new Date().toISOString();
    db.prepare('UPDATE drive_upload_sessions SET received_bytes=?,updated_at=? WHERE id=? AND received_bytes=?').run(received, now, uploadId, session.received_bytes);
    return jsonResponse(res, 200, { ok: true, receivedBytes: received, complete: received === total });
  }
  const mediaComplete = url.pathname.match(/^\/api\/events\/([^/]+)\/media\/uploads\/([^/]+)\/complete$/);
  if (mediaComplete && req.method === 'POST') {
    const eventId = decodeURIComponent(mediaComplete[1]); const uploadId = decodeURIComponent(mediaComplete[2]);
    const eventRow = db.prepare('SELECT * FROM events WHERE id=?').get(eventId);
    const storedFile = db.prepare(`SELECT id,original_name,mime_type,size_bytes,uploaded_at,upload_status FROM media_files WHERE id=? AND event_id=? AND uploaded_by=? AND upload_status='STORED'`).get(uploadId, eventId, member.id);
    if (storedFile) return jsonResponse(res, 200, { ok: true, file: { id: storedFile.id, name: storedFile.original_name, mimeType: storedFile.mime_type, sizeBytes: storedFile.size_bytes, uploadedAt: storedFile.uploaded_at, status: 'STORED' } });
    const session = db.prepare(`SELECT * FROM drive_upload_sessions WHERE id=? AND event_id=? AND member_id=? AND status='UPLOADING'`).get(uploadId, eventId, member.id);
    if (!eventRow || !session) return error(res, 404, 'No se encontró esta subida.', 'upload_not_found');
    const event = eventFromRow(eventRow);
    if (event.status === 'CANCELLED' || !canUpload(event, member)) return error(res, 403, 'Ya no tienes autorización para subir material de este evento.', 'media_upload_forbidden');
    if (session.received_bytes !== session.size_bytes) return error(res, 409, 'La subida está incompleta.', 'upload_incomplete');
    const tempPath = path.join(UPLOAD_DIR, uploadId);
    if (!mediaSignature(tempPath, session.extension)) return error(res, 415, 'El contenido real del archivo no coincide con una fotografía o vídeo admitido.', 'media_signature_invalid');
    const quota = await callDrive('check-storage', { body: JSON.stringify({ requiredBytes: session.size_bytes }), headers: { 'Content-Type': 'application/json' } });
    if (Number.isFinite(Number(quota.availableBytes)) && Number(quota.availableBytes) < session.size_bytes) return error(res, 507, 'El espacio disponible en Google Drive no es suficiente para este archivo.', 'storage_full');
    const folder = await ensureEventDriveFolder(event, member);
    const file = await callDrive('upload-event-media', {
      body: fs.createReadStream(tempPath),
      headers: {
        'Content-Type': session.mime_type,
        'Content-Length': String(session.size_bytes),
        'X-Drive-Folder-Id': folder.drive_folder_id,
        'X-Upload-Id': uploadId,
        'X-Event-Id': event.id,
        'X-Original-Name': Buffer.from(session.original_name, 'utf8').toString('base64url'),
        'X-Upload-Mime-Type': session.mime_type,
        'X-Upload-Size': String(session.size_bytes)
      }
    });
    if (!file.fileId) throw Object.assign(new Error('Drive no confirmó que el archivo se haya guardado.'), { status: 502, code: 'drive_upload_unconfirmed' });
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO media_files(id,event_id,drive_file_id,original_name,mime_type,size_bytes,uploaded_by,uploaded_at,upload_status) VALUES(?,?,?,?,?,?,?,?, 'STORED')`)
      .run(uploadId, eventId, String(file.fileId), session.original_name, session.mime_type, session.size_bytes, member.id, now);
    db.prepare(`UPDATE drive_upload_sessions SET status='STORED',updated_at=? WHERE id=?`).run(now, uploadId);
    fs.rmSync(tempPath, { force: true });
    audit(member, 'media_upload_stored', 'event', eventId, { uploadId, driveFileId: String(file.fileId), size: session.size_bytes });
    return jsonResponse(res, 201, { ok: true, file: { id: uploadId, name: session.original_name, mimeType: session.mime_type, sizeBytes: session.size_bytes, uploadedAt: now, status: 'STORED' } });
  }
  const linkFolder = url.pathname.match(/^\/api\/events\/([^/]+)\/drive-folder$/);
  if (linkFolder && req.method === 'POST') {
    if (!hasPermission(member, 'linkDriveFolder')) return error(res, 403, 'No tienes permiso para vincular carpetas institucionales.', 'forbidden');
    const eventId = decodeURIComponent(linkFolder[1]); const row = db.prepare('SELECT * FROM events WHERE id=?').get(eventId);
    if (!row) return error(res, 404, 'No se encontró el evento.', 'event_not_found');
    const body = await readJson(req); const driveFolderId = String(body.folderId || '').trim();
    if (!/^[\w-]{10,}$/.test(driveFolderId)) return error(res, 400, 'El identificador de Drive no es válido.', 'invalid_folder_id');
    const cfg = driveConfig();
    const verified = await callDrive('verify-event-folder', { body: JSON.stringify({ rootFolderId: cfg.rootFolderId, folderId: driveFolderId }), headers: { 'Content-Type': 'application/json' } });
    if (!verified.folderId || verified.folderId !== driveFolderId || !verified.folderUrl) return error(res, 400, 'La carpeta no se encuentra bajo la carpeta institucional autorizada.', 'folder_outside_root');
    db.prepare(`INSERT INTO drive_event_folders(event_id,drive_folder_id,folder_url,created_at,linked_by) VALUES(?,?,?,?,?)
      ON CONFLICT(event_id) DO UPDATE SET drive_folder_id=excluded.drive_folder_id,folder_url=excluded.folder_url,created_at=excluded.created_at,linked_by=excluded.linked_by`)
      .run(eventId, driveFolderId, verified.folderUrl, verified.createdAt || new Date().toISOString(), member.id);
    audit(member, 'drive_event_folder_linked', 'event', eventId, { driveFolderId });
    return jsonResponse(res, 200, { ok: true, folderUrl: verified.folderUrl });
  }
  const eventMatch = url.pathname.match(/^\/api\/events\/([^/]+)$/);
  if (eventMatch && req.method === 'PUT') {
    if (!hasPermission(member, 'manageEvents')) return error(res, 403, 'No tienes permiso para editar eventos.', 'forbidden');
    const id = decodeURIComponent(eventMatch[1]); const old = db.prepare('SELECT * FROM events WHERE id=?').get(id);
    if (!old) return error(res, 404, 'No se encontró el evento.', 'event_not_found');
    const body = await readJson(req); validateEventInput(body, old); const row = normalizeEventInput(body, member, old); saveEvent(row);
    audit(member, 'update_event', 'event', id); return jsonResponse(res, 200, { ok: true, event: eventFromRow(db.prepare('SELECT * FROM events WHERE id=?').get(id)) });
  }
  if (eventMatch && req.method === 'DELETE') {
    if (!hasPermission(member, 'manageEvents')) return error(res, 403, 'No tienes permiso para cancelar eventos.', 'forbidden');
    const id = decodeURIComponent(eventMatch[1]); const row = db.prepare('SELECT * FROM events WHERE id=?').get(id);
    if (!row) return error(res, 404, 'No se encontró el evento.', 'event_not_found');
    db.prepare(`UPDATE events SET status='CANCELLED',cancelled_at=?,updated_at=? WHERE id=?`).run(new Date().toISOString(), new Date().toISOString(), id);
    audit(member, 'cancel_event', 'event', id); return jsonResponse(res, 200, { ok: true });
  }
  const attendMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/attendance$/);
  if (attendMatch && req.method === 'POST') {
    const id = decodeURIComponent(attendMatch[1]); const row = db.prepare('SELECT * FROM events WHERE id=?').get(id);
    if (!row) return error(res, 404, 'No se encontró el evento.', 'event_not_found');
    const event = eventFromRow(row); if (event.status === 'CANCELLED') return error(res, 409, 'El evento está cancelado.', 'event_cancelled');
    if (!allowedToAttend(event, member)) return error(res, 403, 'Este evento está reservado a otras integrantes.', 'not_eligible');
    if (event.registrationDeadline && new Date(event.registrationDeadline) < new Date()) return error(res, 409, 'Ha finalizado el plazo de inscripción.', 'registration_closed');
    const body = await readJson(req); const now = new Date().toISOString();
    const result = db.prepare('BEGIN IMMEDIATE'); result.run();
    try {
      const current = db.prepare('SELECT * FROM attendance WHERE event_id=? AND member_id=?').get(id, member.id);
      if (body.action === 'cancel') {
        if (event.registrationDeadline && new Date(event.registrationDeadline) < new Date()) {
          db.exec('ROLLBACK'); return error(res, 409, 'Ha finalizado el plazo para cancelar la inscripcion.', 'cancellation_closed');
        }
        if (!current || !['REQUESTED','CONFIRMED'].includes(current.status)) { db.exec('ROLLBACK'); return error(res, 409, 'No tienes una inscripción activa que puedas cancelar.', 'no_active_attendance'); }
        db.prepare(`UPDATE attendance SET status='CANCELLED',updated_at=? WHERE event_id=? AND member_id=?`).run(now, id, member.id);
      } else {
        if (current && ['REQUESTED','CONFIRMED'].includes(current.status)) { db.exec('ROLLBACK'); return error(res, 409, current.status === 'CONFIRMED' ? 'Tu asistencia ya está confirmada.' : 'Tu solicitud está pendiente de confirmación.', 'already_registered'); }
        if (event.maxSeats !== null) {
          const used = activeSeatCount(db.prepare('SELECT status FROM attendance WHERE event_id=?').all(id).map(row => row.status));
          if (used >= event.maxSeats) { db.exec('ROLLBACK'); return error(res, 409, 'Este evento ha alcanzado el número máximo de asistentes.', 'event_full'); }
        }
        const status = event.approvalRequired ? 'REQUESTED' : 'CONFIRMED';
        db.prepare(`INSERT INTO attendance(id,event_id,member_id,status,requested_at,updated_at,note)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(event_id,member_id) DO UPDATE SET status=excluded.status,requested_at=excluded.requested_at,updated_at=excluded.updated_at,note=excluded.note,approved_by=NULL,attended_at=NULL`)
          .run(crypto.randomUUID(), id, member.id, status, now, now, String(body.note || '').slice(0, 1000));
      }
      db.exec('COMMIT'); audit(member, body.action === 'cancel' ? 'cancel_attendance' : 'request_attendance', 'event', id);
      const a = db.prepare('SELECT status FROM attendance WHERE event_id=? AND member_id=?').get(id, member.id);
      return jsonResponse(res, 200, { ok: true, status: a?.status, message: a?.status === 'REQUESTED' ? 'Tu asistencia está pendiente de confirmación.' : a?.status === 'CONFIRMED' ? 'Asistencia confirmada.' : 'Inscripción cancelada.' });
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  const attendanceAction = url.pathname.match(/^\/api\/events\/([^/]+)\/attendance\/([^/]+)\/(approve|reject|attended)$/);
  if (attendanceAction && req.method === 'POST') {
    const id = decodeURIComponent(attendanceAction[1]); const memberId = decodeURIComponent(attendanceAction[2]);
    const eventRow = db.prepare('SELECT * FROM events WHERE id=?').get(id); if (!eventRow) return error(res, 404, 'No se encontró el evento.', 'event_not_found');
    const event = eventFromRow(eventRow); if (!canApprove(event, member)) return error(res, 403, 'No tienes permiso para confirmar esta asistencia.', 'forbidden');
    const action = attendanceAction[3]; const now = new Date().toISOString();
    const tx = db.prepare('BEGIN IMMEDIATE'); tx.run();
    try {
      const record = db.prepare('SELECT * FROM attendance WHERE event_id=? AND member_id=?').get(id, memberId);
      if (!record) { db.exec('ROLLBACK'); return error(res, 404, 'No existe solicitud de asistencia.', 'attendance_not_found'); }
      const status = attendanceTransition(action, record.status);
      if (!status) { db.exec('ROLLBACK'); return error(res, 409, 'El estado de asistencia ya no permite esta acción.', 'invalid_attendance_transition'); }
      const target = db.prepare('SELECT id,role_key,active FROM members WHERE id=?').get(memberId);
      if (!target?.active || (status === 'CONFIRMED' && !allowedToAttend(event, { id: target.id, roleKey: target.role_key }))) {
        db.exec('ROLLBACK'); return error(res, 409, 'La integrante ya no está autorizada para asistir a este evento.', 'attendance_no_longer_eligible');
      }
      if (status === 'CONFIRMED' && event.maxSeats !== null) {
        const used = activeSeatCount(db.prepare('SELECT status FROM attendance WHERE event_id=? AND member_id<>?').all(id, memberId).map(row => row.status));
        if (used >= event.maxSeats) { db.exec('ROLLBACK'); return error(res, 409, 'Este evento ha alcanzado el número máximo de asistentes.', 'event_full'); }
      }
      db.prepare('UPDATE attendance SET status=?,approved_by=?,updated_at=?,attended_at=? WHERE event_id=? AND member_id=?')
        .run(status, member.id, now, status === 'ATTENDED' ? now : null, id, memberId);
      db.exec('COMMIT'); audit(member, `attendance_${action}`, 'event', id, { memberId });
      return jsonResponse(res, 200, { ok: true, status });
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  const calendarMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/calendar\.ics$/);
  if (req.method === 'GET' && calendarMatch) {
    const id = decodeURIComponent(calendarMatch[1]);
    const row = db.prepare('SELECT * FROM events WHERE id=?').get(id);
    if (!row) return error(res, 404, 'Event not found.', 'event_not_found');
    const event = eventFromRow(row);
    if (!canView(event, member)) return error(res, 404, 'Event not found.', 'event_not_found');
    if (!event.exportable || event.status === 'CANCELLED' || event.visibility === 'RESTRICTED') return error(res, 409, 'This event is unavailable for export.', 'not_exportable');
    const calendar = makeIcs(event);
    const safeFileId = Buffer.from(String(event.id), 'utf8').toString('base64url');
    res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `attachment; filename="evento-${safeFileId}.ics"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(calendar); return;
  }
  if (req.method === 'GET' && url.pathname === '/api/admin/audit') {
    if (!isAdmin(member)) return error(res, 403, 'Solo administración puede consultar la trazabilidad.', 'forbidden');
    return jsonResponse(res, 200, { ok: true, entries: db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all() });
  }
  return error(res, 404, 'No se encontró esta ruta.', 'not_found');
}

function contentType(file) {
  return ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon' })[path.extname(file).toLowerCase()] || 'application/octet-stream';
}
function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, relative);
  if (!file.startsWith(`${path.resolve(PUBLIC_DIR)}${path.sep}`) && file !== path.join(PUBLIC_DIR, 'index.html')) return error(res, 403, 'Acceso denegado.');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return error(res, 404, 'No se encontró el archivo.');
  res.writeHead(200, { 'Content-Type': contentType(file), 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Cache-Control': path.basename(file).includes('.') ? 'no-cache' : 'public,max-age=300' });
  fs.createReadStream(file).pipe(res);
}
function initializeBootstrap() { defaultRoleAccess(); }
initializeBootstrap();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('Request error:', e.message);
    return error(res, status, status >= 500 ? 'Ha ocurrido un error interno.' : e.message, status >= 500 ? 'internal_error' : 'invalid_request');
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`Agenda server listening on ${PORT}`));
process.on('SIGTERM', () => { server.close(() => { db.close(); process.exit(0); }); });
process.on('SIGINT', () => { server.close(() => { db.close(); process.exit(0); }); });
