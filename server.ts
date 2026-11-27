import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import nodemailer from 'nodemailer';
import {
  PRIMARY_ADMIN_EMAIL,
  SESSION_DURATION_MS,
  SHARED_STUDIO_ID,
  SIMULATION_RECORD_IDS,
  VENUE_DEFAULTS,
  buildProductionStudioDefaults,
  formatLocalDate,
  renderNotificationTemplate,
  timeToMinutes,
} from './src/lib/seedStudio.ts';
import type {
  Appointment,
  AppointmentStatus,
  AuthorizedUser,
  AuthorizedUserRole,
  Client,
  ClientSessionProfile,
  CreditDeduction,
  MembershipStatus,
  MembershipTier,
  NotificationChannel,
  NotificationLog,
  NotificationRule,
  PermissionKey,
  SessionUser,
  SpaRoom,
  SpaService,
  StaffMember,
  Studio,
  UserPermissions,
} from './src/types/spa.ts';

interface StoredClient extends Client {
  passwordHash?: string;
}

function resolveServerPort(): number {
  const portFlagIdx = process.argv.indexOf('--port');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const parsed = Number(process.argv[portFlagIdx + 1]);
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
  }
  const eqArg = process.argv.find((arg) => arg.startsWith('--port='));
  if (eqArg) {
    const parsed = Number(eqArg.slice('--port='.length));
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
  }
  if (process.env.NODE_ENV === 'production' && process.env.PORT) {
    const parsed = Number(process.env.PORT);
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
  }
  return 3000;
}

const PORT = resolveServerPort();
const DATA_DIR = path.resolve(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'wellspa.db');
const LEGACY_SECRET_PATH = path.join(DATA_DIR, '.session_secret');

function loadSessionSecret(): string {
  // Clean up any legacy plaintext session secret file from disk
  try {
    if (fs.existsSync(LEGACY_SECRET_PATH)) {
      fs.unlinkSync(LEGACY_SECRET_PATH);
    }
  } catch {
    // Ignore cleanup errors
  }
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  return crypto.randomBytes(32).toString('hex');
}

const SESSION_SECRET = loadSessionSecret();
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS app_users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    full_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    permissions_json TEXT NOT NULL,
    created_by_uid TEXT NOT NULL,
    created_by_email TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS studios (
    id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS studio_records (
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (collection, id)
  );
  CREATE TABLE IF NOT EXISTS pending_cloud_ops (
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    op TEXT NOT NULL,
    queued_at TEXT NOT NULL,
    PRIMARY KEY (collection, id)
  );
  CREATE TABLE IF NOT EXISTS pending_user_ops (
    email TEXT PRIMARY KEY,
    op TEXT NOT NULL,
    queued_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_audit_logs (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    actor_email TEXT NOT NULL,
    ip_address TEXT NOT NULL,
    details TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

function recordAuditLog(eventType: string, actorEmail: string, ipAddress: string, details: string): void {
  try {
    const id = `aud_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO auth_audit_logs (id, event_type, actor_email, ip_address, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, eventType, actorEmail.slice(0, 160), ipAddress.slice(0, 80), details.slice(0, 300), now);
    // Keep only the latest 500 audit events
    db.prepare(
      `DELETE FROM auth_audit_logs WHERE id NOT IN (
        SELECT id FROM auth_audit_logs ORDER BY created_at DESC LIMIT 500
      )`,
    ).run();
  } catch {
    // Non-fatal audit logging failure
  }
}

function getEnvAdminCredentials(): { email: string; password: string } | null {
  const pw = (process.env.ADMIN_PASSWORD || '').trim();
  if (!pw) return null;
  const email = (process.env.ADMIN_EMAIL || PRIMARY_ADMIN_EMAIL).trim().toLowerCase();
  return { email, password: pw };
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hasClaimedLocalAdmin(): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM app_users
       WHERE role = 'admin' AND active = 1
       AND created_by_uid NOT IN ('firestore_admin', 'firebase_sync')`,
    )
    .get() as { cnt: number };
  return row.cnt > 0;
}

function migrateLegacyStudioBranding(): void {
  const row = db
    .prepare('SELECT data_json FROM studios WHERE id = ?')
    .get(SHARED_STUDIO_ID) as { data_json: string } | undefined;
  if (row) {
    try {
      const studioData = JSON.parse(row.data_json) as Studio;
      const nextName =
        studioData.name === 'SUN & MOON Hotel, WELL SPA' || /solace spa/i.test(studioData.name ?? '')
          ? VENUE_DEFAULTS.name
          : studioData.name || VENUE_DEFAULTS.name;
      const nextVenue = studioData.venueName || VENUE_DEFAULTS.venueName;
      const nextAddress =
        !studioData.address || studioData.address === '742 Mercer Street, Suite 3B · Seattle, WA'
          ? VENUE_DEFAULTS.address
          : studioData.address;
      const nextPhone =
        !studioData.phone || studioData.phone === '+1 (206) 555-0184'
          ? VENUE_DEFAULTS.phone
          : studioData.phone;
      const nextEmail = studioData.contactEmail || VENUE_DEFAULTS.contactEmail;
      const nextTgContacts = studioData.telegramContacts || VENUE_DEFAULTS.telegramContacts;
      const nextTgChannel = studioData.telegramChannel || VENUE_DEFAULTS.telegramChannel;
      const nextTimezone =
        !studioData.timezone || studioData.timezone === 'America/Los_Angeles'
          ? VENUE_DEFAULTS.timezone
          : studioData.timezone;
      if (
        nextName !== studioData.name ||
        nextVenue !== studioData.venueName ||
        nextAddress !== studioData.address ||
        nextPhone !== studioData.phone ||
        nextEmail !== studioData.contactEmail ||
        nextTgContacts !== studioData.telegramContacts ||
        nextTgChannel !== studioData.telegramChannel ||
        nextTimezone !== studioData.timezone
      ) {
        const now = new Date().toISOString();
        db.prepare('UPDATE studios SET data_json = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify({
            ...studioData,
            name: nextName,
            venueName: nextVenue,
            address: nextAddress,
            phone: nextPhone,
            contactEmail: nextEmail,
            telegramContacts: nextTgContacts,
            telegramChannel: nextTgChannel,
            timezone: nextTimezone,
            updatedAt: now,
          }),
          now,
          SHARED_STUDIO_ID,
        );
      }
    } catch {
      // Ignore malformed legacy payload
    }
  }

  const logRows = db
    .prepare("SELECT id, data_json FROM studio_records WHERE collection = 'notificationLogs'")
    .all() as Array<{ id: string; data_json: string }>;
  for (const logRow of logRows) {
    if (
      logRow.data_json.includes('SUN & MOON Hotel, WELL SPA') ||
      /solace spa/i.test(logRow.data_json)
    ) {
      const updatedJson = logRow.data_json
        .replaceAll('SUN & MOON Hotel, WELL SPA', 'WELL SPA')
        .replace(/Solace Spa(?:\s*&\s*Booking)?/gi, 'WELL SPA');
      db.prepare('UPDATE studio_records SET data_json = ? WHERE collection = ? AND id = ?').run(
        updatedJson,
        'notificationLogs',
        logRow.id,
      );
    }
  }
}

migrateLegacyStudioBranding();

const ALL_PERMISSIONS: UserPermissions = {
  appointments: true,
  staff: true,
  memberships: true,
  notifications: true,
  services: true,
  reports: true,
  booking_portal: true,
  users: true,
};

function defaultPermissionsForRole(role: AuthorizedUserRole): UserPermissions {
  if (role === 'admin') {
    return { ...ALL_PERMISSIONS };
  }
  if (role === 'manager') {
    return {
      appointments: true,
      staff: true,
      memberships: true,
      notifications: true,
      services: true,
      reports: true,
      booking_portal: true,
      users: false,
    };
  }
  return {
    appointments: true,
    staff: true,
    memberships: false,
    notifications: false,
    services: false,
    reports: false,
    booking_portal: true,
    users: false,
  };
}

function normalizePermissions(raw: unknown, role: AuthorizedUserRole, isPrimary: boolean): UserPermissions {
  if (isPrimary) return { ...ALL_PERMISSIONS };
  const base = defaultPermissionsForRole(role);
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;
  return {
    appointments: typeof obj.appointments === 'boolean' ? obj.appointments : base.appointments,
    staff: typeof obj.staff === 'boolean' ? obj.staff : base.staff,
    memberships: typeof obj.memberships === 'boolean' ? obj.memberships : base.memberships,
    notifications: typeof obj.notifications === 'boolean' ? obj.notifications : base.notifications,
    services: typeof obj.services === 'boolean' ? obj.services : base.services,
    reports: typeof obj.reports === 'boolean' ? obj.reports : base.reports,
    booking_portal: typeof obj.booking_portal === 'boolean' ? obj.booking_portal : base.booking_portal,
    users: typeof obj.users === 'boolean' ? obj.users : base.users,
  };
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(32).toString('hex'));

function passwordTag(storedHash?: string): string {
  if (!storedHash) return '';
  return crypto.createHash('sha256').update(storedHash).digest('hex').slice(0, 12);
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, keyHex] = stored.split(':');
  if (!salt || !keyHex || keyHex.length !== 128) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const storedBuf = Buffer.from(keyHex, 'hex');
    if (derived.length !== storedBuf.length) return false;
    return crypto.timingSafeEqual(derived, storedBuf);
  } catch {
    return false;
  }
}

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_ACCOUNT_FAILURES = 8;
const MAX_IP_FAILURES = 25;
const loginFailures = new Map<string, { count: number; resetAt: number }>();
const revokedTokens = new Map<string, number>();

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function checkLoginRateLimit(ip: string, email: string): number {
  const now = Date.now();
  for (const [k, entry] of loginFailures.entries()) {
    if (entry.resetAt <= now) loginFailures.delete(k);
  }
  const acctEntry = loginFailures.get(`acct:${ip}:${email}`);
  if (acctEntry && acctEntry.resetAt > now && acctEntry.count >= MAX_ACCOUNT_FAILURES) {
    return Math.ceil((acctEntry.resetAt - now) / 1000);
  }
  const ipEntry = loginFailures.get(`ip:${ip}`);
  if (ipEntry && ipEntry.resetAt > now && ipEntry.count >= MAX_IP_FAILURES) {
    return Math.ceil((ipEntry.resetAt - now) / 1000);
  }
  return 0;
}

function recordLoginFailure(ip: string, email: string): void {
  const now = Date.now();
  const acctKey = `acct:${ip}:${email}`;
  const acct = loginFailures.get(acctKey);
  if (!acct || acct.resetAt <= now) {
    loginFailures.set(acctKey, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    acct.count += 1;
  }
  const ipKey = `ip:${ip}`;
  const ipRec = loginFailures.get(ipKey);
  if (!ipRec || ipRec.resetAt <= now) {
    loginFailures.set(ipKey, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    ipRec.count += 1;
  }
}

function clearLoginFailures(ip: string, email: string): void {
  loginFailures.delete(`acct:${ip}:${email}`);
}

function revokeSessionToken(token: string | null, exp?: number): void {
  if (!token) return;
  const now = Date.now();
  for (const [t, expiry] of revokedTokens.entries()) {
    if (expiry <= now) revokedTokens.delete(t);
  }
  revokedTokens.set(token, exp && exp > now ? exp : now + SESSION_DURATION_MS);
}

function isTokenRevoked(token: string): boolean {
  const exp = revokedTokens.get(token);
  if (!exp) return false;
  if (Date.now() >= exp) {
    revokedTokens.delete(token);
    return false;
  }
  return true;
}

function isHttpsRequest(req: Request): boolean {
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
}

function appendSetCookieHeader(res: Response, cookieStr: string): void {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', cookieStr);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing.map(String), cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieStr]);
  }
}

function setSessionCookie(req: Request, res: Response, name: string, token: string): void {
  const maxAgeSec = Math.floor(SESSION_DURATION_MS / 1000);
  if (isHttpsRequest(req)) {
    appendSetCookieHeader(
      res,
      `${name}=${encodeURIComponent(token)}; Max-Age=${maxAgeSec}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`,
    );
  } else {
    appendSetCookieHeader(
      res,
      `${name}=${encodeURIComponent(token)}; Max-Age=${maxAgeSec}; Path=/; HttpOnly; SameSite=Lax`,
    );
  }
}

function clearSessionCookie(req: Request, res: Response, name: string): void {
  if (isHttpsRequest(req)) {
    appendSetCookieHeader(
      res,
      `${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`,
    );
  } else {
    appendSetCookieHeader(
      res,
      `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`,
    );
  }
}

function verifyMutationCsrf(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const hasExplicitTokenHeader = Boolean(
    req.headers.authorization?.startsWith('Bearer ') ||
      (typeof req.headers['x-client-token'] === 'string' && req.headers['x-client-token'].trim()),
  );
  if (hasExplicitTokenHeader) {
    next();
    return;
  }
  const hasCookieSession = Boolean(
    extractCookieValue(req, 'wellspa_session') || extractCookieValue(req, 'wellspa_client_session'),
  );
  if (!hasCookieSession) {
    next();
    return;
  }
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') {
    next();
    return;
  }
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) {
        next();
        return;
      }
    } catch {
      // Invalid Origin header
    }
  }
  res.status(403).json({ error: 'Cross-site request rejected.' });
}

interface TokenPayload {
  uid: string;
  scope?: 'staff';
  ptag?: string;
  iat: number;
  exp: number;
}

interface ClientTokenPayload {
  cid: string;
  scope: 'client';
  ptag?: string;
  iat: number;
  exp: number;
}

function signSessionToken(uid: string, ptag = ''): { token: string; expiresAt: number } {
  const iat = Date.now();
  const exp = iat + SESSION_DURATION_MS;
  const payload: TokenPayload = { uid, scope: 'staff', ptag, iat, exp };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return { token: `${encoded}.${sig}`, expiresAt: exp };
}

function verifySessionToken(token: string): TokenPayload | null {
  if (isTokenRevoked(token)) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      uid?: string;
      scope?: string;
      ptag?: string;
      iat?: number;
      exp?: number;
    };
    if (
      payload.scope === 'client' ||
      !payload.uid ||
      typeof payload.exp !== 'number' ||
      Date.now() >= payload.exp
    ) {
      return null;
    }
    return {
      uid: payload.uid,
      scope: 'staff',
      ptag: typeof payload.ptag === 'string' ? payload.ptag : '',
      iat: typeof payload.iat === 'number' ? payload.iat : 0,
      exp: payload.exp,
    };
  } catch {
    return null;
  }
}

function signClientSessionToken(cid: string, ptag = ''): { token: string; expiresAt: number } {
  const iat = Date.now();
  const exp = iat + SESSION_DURATION_MS;
  const payload: ClientTokenPayload = { cid, scope: 'client', ptag, iat, exp };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return { token: `${encoded}.${sig}`, expiresAt: exp };
}

function verifyClientSessionToken(token: string): ClientTokenPayload | null {
  if (isTokenRevoked(token)) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as ClientTokenPayload;
    if (
      payload.scope !== 'client' ||
      !payload.cid ||
      typeof payload.exp !== 'number' ||
      Date.now() >= payload.exp
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function sanitizeClientProfile(client: StoredClient): ClientSessionProfile {
  return {
    id: client.id,
    fullName: client.fullName,
    email: client.email,
    phone: client.phone,
    membershipTierId: client.membershipTierId,
    membershipTierName: client.membershipTierName,
    membershipStatus: client.membershipStatus,
    creditsRemaining: client.creditsRemaining,
    nextRenewalDate: client.nextRenewalDate,
    totalVisits: client.totalVisits,
    lifetimeSpend: client.lifetimeSpend,
  };
}

function computeCreditDeduction(
  servicePrice: number,
  availableCredits: number,
  requestedCredits?: number,
  legacyUseFlag?: boolean,
): { creditsUsed: number; amountPaid: number; usedMembershipCredit: boolean } {
  const safePrice = Math.max(0, Number(servicePrice) || 0);
  const safeAvailable = Math.max(0, Math.floor(Number(availableCredits) || 0));
  let creditsUsed = 0;

  if (typeof requestedCredits === 'number' && Number.isFinite(requestedCredits)) {
    creditsUsed = Math.max(0, Math.min(Math.floor(requestedCredits), safeAvailable, safePrice));
  } else if (legacyUseFlag && safeAvailable > 0) {
    creditsUsed = Math.max(0, Math.min(safeAvailable, safePrice));
  }

  const amountPaid = Math.max(0, safePrice - creditsUsed);
  return {
    creditsUsed,
    amountPaid,
    usedMembershipCredit: creditsUsed > 0,
  };
}

function stripClientPassword(client: StoredClient): Client {
  const { passwordHash: _ignored, ...safeClient } = client;
  return safeClient;
}

interface DbUserRow {
  id: string;
  email: string;
  full_name: string;
  password_hash: string;
  role: string;
  is_primary: number;
  active: number;
  permissions_json: string;
  created_by_uid: string;
  created_by_email: string;
  created_at: string;
  updated_at: string;
}

function rowToAuthorizedUser(row: DbUserRow): AuthorizedUser {
  const role = (row.role === 'admin' || row.role === 'manager' ? row.role : 'staff') as AuthorizedUserRole;
  const isPrimary = row.is_primary === 1;
  let parsedPerms: unknown = null;
  try {
    parsedPerms = JSON.parse(row.permissions_json);
  } catch {
    parsedPerms = null;
  }
  return {
    id: row.id,
    uid: row.id,
    email: row.email,
    fullName: row.full_name,
    role,
    isPrimaryAdmin: isPrimary,
    active: row.active === 1,
    permissions: normalizePermissions(parsedPerms, role, isPrimary),
    createdByUid: row.created_by_uid,
    createdByEmail: row.created_by_email,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSessionUser(row: DbUserRow): SessionUser {
  const full = rowToAuthorizedUser(row);
  return {
    uid: full.uid,
    email: full.email,
    fullName: full.fullName,
    displayName: full.fullName,
    role: full.role,
    isPrimaryAdmin: full.isPrimaryAdmin,
    active: full.active,
    permissions: full.permissions,
  };
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function nowTimeLabel(): string {
  const now = new Date();
  return `Today · ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

const sseClients = new Set<Response>();

function emitStudioEvent(reason: string): void {
  const payload = JSON.stringify({ reason, at: Date.now() });
  for (const clientRes of sseClients) {
    try {
      clientRes.write(`event: studio_update\ndata: ${payload}\n\n`);
    } catch {
      sseClients.delete(clientRes);
    }
  }
}

function ensureProductionStudioInitialized(ownerId: string): void {
  const existing = db.prepare('SELECT id FROM studios WHERE id = ?').get(SHARED_STUDIO_ID) as
    | { id: string }
    | undefined;
  if (existing) return;

  const now = new Date().toISOString();
  const defaults = buildProductionStudioDefaults(ownerId, [ownerId]);
  db.prepare('INSERT INTO studios (id, data_json, updated_at) VALUES (?, ?, ?)').run(
    SHARED_STUDIO_ID,
    JSON.stringify({ ...defaults.studio, id: SHARED_STUDIO_ID, createdAt: now, updatedAt: now }),
    now,
  );

  const insertRec = db.prepare(
    'INSERT OR REPLACE INTO studio_records (collection, id, data_json, updated_at) VALUES (?, ?, ?, ?)',
  );

  for (const rule of defaults.notificationRules) {
    insertRec.run(
      'notificationRules',
      rule.id,
      JSON.stringify({ ...rule, memberUids: [ownerId], createdAt: now, updatedAt: now }),
      now,
    );
  }
}

function purgeSimulationRecordsFromSqlite(): number {
  let deletedCount = 0;
  const delStmt = db.prepare('DELETE FROM studio_records WHERE collection = ? AND id = ?');
  for (const [collectionName, ids] of Object.entries(SIMULATION_RECORD_IDS)) {
    for (const id of ids) {
      const result = delStmt.run(collectionName, id);
      deletedCount += Number(result.changes);
    }
  }

  const studioRow = db.prepare('SELECT data_json FROM studios WHERE id = ?').get(SHARED_STUDIO_ID) as
    | { data_json: string }
    | undefined;
  let wasSeeded = false;
  if (studioRow) {
    try {
      const studioData = JSON.parse(studioRow.data_json) as Studio;
      wasSeeded = Boolean(studioData.seeded);
      const nextAddress =
        !studioData.address || studioData.address === '742 Mercer Street, Suite 3B · Seattle, WA'
          ? VENUE_DEFAULTS.address
          : studioData.address;
      const nextPhone =
        !studioData.phone || studioData.phone === '+1 (206) 555-0184'
          ? VENUE_DEFAULTS.phone
          : studioData.phone;
      if (wasSeeded || nextAddress !== studioData.address || nextPhone !== studioData.phone) {
        const now = new Date().toISOString();
        db.prepare('UPDATE studios SET data_json = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify({
            ...studioData,
            venueName: studioData.venueName || VENUE_DEFAULTS.venueName,
            address: nextAddress,
            phone: nextPhone,
            contactEmail: studioData.contactEmail || VENUE_DEFAULTS.contactEmail,
            telegramContacts: studioData.telegramContacts || VENUE_DEFAULTS.telegramContacts,
            telegramChannel: studioData.telegramChannel || VENUE_DEFAULTS.telegramChannel,
            seeded: false,
            updatedAt: now,
          }),
          now,
          SHARED_STUDIO_ID,
        );
      }
    } catch {
      // Ignore malformed studio JSON
    }
  }

  if (wasSeeded) {
    const rules = getCollection<NotificationRule>('notificationRules');
    for (const rule of rules) {
      const cleanedBody = rule.bodyTemplate.replace(' when you arrive at Mercer St.', ' when you arrive.');
      const nextSent =
        (rule.id === 'rule_confirm' && rule.sentCount === 142) ||
        (rule.id === 'rule_24h' && rule.sentCount === 128) ||
        (rule.id === 'rule_2h' && rule.sentCount === 94) ||
        (rule.id === 'rule_rebook' && rule.sentCount === 118) ||
        (rule.id === 'rule_membership' && rule.sentCount === 64)
          ? 0
          : rule.sentCount;
      if (cleanedBody !== rule.bodyTemplate || nextSent !== rule.sentCount) {
        const now = new Date().toISOString();
        db.prepare(
          'INSERT OR REPLACE INTO studio_records (collection, id, data_json, updated_at) VALUES (?, ?, ?, ?)',
        ).run(
          'notificationRules',
          rule.id,
          JSON.stringify({ ...rule, bodyTemplate: cleanedBody, sentCount: nextSent, updatedAt: now }),
          now,
        );
      }
    }
  }

  return deletedCount;
}

interface SyncTracker {
  upserts: Map<string, Set<string>>;
  deletes: Map<string, Set<string>>;
}

const syncTrackerStorage = new AsyncLocalStorage<SyncTracker>();

function trackSyncUpsert(collectionName: string, id: string): void {
  const tracker = syncTrackerStorage.getStore();
  if (!tracker) return;
  let u = tracker.upserts.get(collectionName);
  if (!u) {
    u = new Set<string>();
    tracker.upserts.set(collectionName, u);
  }
  u.add(id);
  tracker.deletes.get(collectionName)?.delete(id);
}

function trackSyncDelete(collectionName: string, id: string): void {
  const tracker = syncTrackerStorage.getStore();
  if (!tracker) return;
  let d = tracker.deletes.get(collectionName);
  if (!d) {
    d = new Set<string>();
    tracker.deletes.set(collectionName, d);
  }
  d.add(id);
  tracker.upserts.get(collectionName)?.delete(id);
}

function collectSyncOps(): {
  upserts: Record<string, Array<Record<string, unknown> & { id: string }>>;
  deletes: Record<string, string[]>;
} | null {
  const tracker = syncTrackerStorage.getStore();
  if (!tracker) return null;
  const upserts: Record<string, Array<Record<string, unknown> & { id: string }>> = {};
  const deletes: Record<string, string[]> = {};
  let hasAny = false;

  for (const [colName, ids] of tracker.upserts.entries()) {
    const records: Array<Record<string, unknown> & { id: string }> = [];
    for (const id of ids) {
      const rec = getRecord<Record<string, unknown> & { id: string }>(colName, id);
      if (!rec) continue;
      if (colName === 'clients') {
        records.push(stripClientPassword(rec as unknown as StoredClient) as unknown as Record<string, unknown> & { id: string });
      } else {
        records.push(rec);
      }
    }
    if (records.length > 0) {
      upserts[colName] = records;
      hasAny = true;
    }
  }

  for (const [colName, ids] of tracker.deletes.entries()) {
    if (ids.size > 0) {
      deletes[colName] = Array.from(ids);
      hasAny = true;
    }
  }

  return hasAny ? { upserts, deletes } : null;
}

function getCollection<T extends { id: string }>(collectionName: string): T[] {
  const rows = db
    .prepare('SELECT data_json FROM studio_records WHERE collection = ?')
    .all(collectionName) as Array<{ data_json: string }>;
  return rows.map((r) => JSON.parse(r.data_json) as T);
}

function getRecord<T extends { id: string }>(collectionName: string, id: string): T | null {
  const row = db
    .prepare('SELECT data_json FROM studio_records WHERE collection = ? AND id = ?')
    .get(collectionName, id) as { data_json: string } | undefined;
  return row ? (JSON.parse(row.data_json) as T) : null;
}

function queuePendingCloudOp(collectionName: string, id: string, op: 'upsert' | 'delete'): void {
  const now = new Date().toISOString();
  db.prepare(
    'INSERT OR REPLACE INTO pending_cloud_ops (collection, id, op, queued_at) VALUES (?, ?, ?, ?)',
  ).run(collectionName, id, op, now);
}

function queuePendingUserOp(email: string, op: 'upsert' | 'delete'): void {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return;
  const now = new Date().toISOString();
  db.prepare(
    'INSERT OR REPLACE INTO pending_user_ops (email, op, queued_at) VALUES (?, ?, ?)',
  ).run(cleanEmail, op, now);
}

function saveRecord(collectionName: string, id: string, data: Record<string, unknown>): void {
  const now = new Date().toISOString();
  const payload = { ...data, id, updatedAt: now };
  db.prepare(
    'INSERT OR REPLACE INTO studio_records (collection, id, data_json, updated_at) VALUES (?, ?, ?, ?)',
  ).run(collectionName, id, JSON.stringify(payload), now);
  trackSyncUpsert(collectionName, id);
  emitStudioEvent(`${collectionName}:save:${id}`);
}

function deleteRecord(collectionName: string, id: string): void {
  db.prepare('DELETE FROM studio_records WHERE collection = ? AND id = ?').run(collectionName, id);
  trackSyncDelete(collectionName, id);
  emitStudioEvent(`${collectionName}:delete:${id}`);
}

purgeSimulationRecordsFromSqlite();

interface AuthedRequest extends Request {
  sessionUser?: SessionUser;
  sessionExpiresAt?: number;
  clientRecord?: StoredClient;
}

function extractCookieValue(req: Request, cookieName: string): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const [k, ...v] = part.trim().split('=');
    if (k === cookieName) {
      return decodeURIComponent(v.join('='));
    }
  }
  return null;
}

function extractToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return extractCookieValue(req, 'wellspa_session');
}

function extractClientToken(req: Request): string | null {
  const headerToken = req.headers['x-client-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const candidate = authHeader.slice(7).trim();
    if (verifyClientSessionToken(candidate)) {
      return candidate;
    }
  }
  return extractCookieValue(req, 'wellspa_client_session');
}

function resolveClientSessionFromRequest(
  req: Request,
): { client: StoredClient; expiresAt: number } | null {
  const token = extractClientToken(req);
  if (!token) return null;
  const payload = verifyClientSessionToken(token);
  if (!payload) return null;
  const client = getRecord<StoredClient>('clients', payload.cid);
  if (!client) return null;
  if (payload.ptag && payload.ptag !== passwordTag(client.passwordHash)) {
    return null;
  }
  return { client, expiresAt: payload.exp };
}

function resolveClientFromRequest(req: Request): StoredClient | null {
  return resolveClientSessionFromRequest(req)?.client ?? null;
}

function requireClientAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const resolved = resolveClientSessionFromRequest(req);
  if (!resolved) {
    res.status(401).json({ error: 'Your login session has ended. Please sign in with your password.' });
    return;
  }
  req.clientRecord = resolved.client;
  req.sessionExpiresAt = resolved.expiresAt;
  next();
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }
  const payload = verifySessionToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Your 8-hour login session has ended. Please sign in again with your password.' });
    return;
  }
  const userRow = db.prepare('SELECT * FROM app_users WHERE id = ?').get(payload.uid) as unknown as
    | DbUserRow
    | undefined;
  if (!userRow || userRow.active !== 1) {
    res.status(403).json({ error: 'Your account is inactive or no longer authorized.' });
    return;
  }
  if (payload.ptag && payload.ptag !== passwordTag(userRow.password_hash)) {
    res.status(401).json({ error: 'Your password was updated. Please sign in again with your password.' });
    return;
  }
  req.sessionUser = rowToSessionUser(userRow);
  req.sessionExpiresAt = payload.exp;
  next();
}

function requireAnyPermission(...keys: PermissionKey[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const user = req.sessionUser;
    if (!user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (user.isPrimaryAdmin || keys.some((k) => user.permissions[k])) {
      next();
      return;
    }
    res.status(403).json({ error: 'You do not have permission to perform this action.' });
  };
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction): void {
  const user = req.sessionUser;
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (user.isPrimaryAdmin || user.role === 'admin') {
    next();
    return;
  }
  res.status(403).json({
    error: 'Only Administrator accounts can edit records, reset passwords, or delete items.',
  });
}

function hasTherapistTimeConflict(
  staffId: string,
  date: string,
  startTime: string,
  durationMinutes: number,
  excludeAppointmentId?: string,
): boolean {
  const newStart = timeToMinutes(startTime);
  const newEnd = newStart + Math.max(15, durationMinutes) + 15;
  const existing = getCollection<Appointment>('appointments');
  return existing.some((a) => {
    if (excludeAppointmentId && a.id === excludeAppointmentId) return false;
    if (a.staffId !== staffId || a.date !== date) return false;
    if (a.status === 'cancelled' || a.status === 'no_show') return false;
    const bStart = timeToMinutes(a.startTime);
    const bEnd = bStart + a.durationMinutes + 15;
    return newStart < bEnd && newEnd > bStart;
  });
}

function resolveNotificationChannels(
  ruleChannel: NotificationRule['channel'],
  email: string,
  phone: string,
  emailOptIn = true,
  smsOptIn = true,
): NotificationChannel[] {
  const hasEmail = Boolean(email.trim()) && emailOptIn;
  const hasPhone = Boolean(phone.trim()) && smsOptIn;

  if (ruleChannel === 'Email + SMS') {
    const list: NotificationChannel[] = [];
    if (hasEmail) list.push('Email');
    if (hasPhone) list.push('SMS');
    if (list.length === 0) {
      if (email.trim()) list.push('Email');
      else if (phone.trim()) list.push('SMS');
    }
    return list;
  }
  if (ruleChannel === 'Email') {
    if (hasEmail || email.trim()) return ['Email'];
    return phone.trim() ? ['SMS'] : [];
  }
  if (hasPhone || phone.trim()) return ['SMS'];
  return email.trim() ? ['Email'] : [];
}

interface SmtpSettingsStored {
  enabled: boolean;
  host: string;
  port: number;
  smtpUser: string;
  smtpAppPassword: string;
  fromName: string;
  lastVerifiedAt: string | null;
  lastError: string | null;
  fromEnv?: boolean;
  envFingerprint?: string;
}

export interface SafeSmtpStatus {
  configured: boolean;
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  smtpUser: string;
  fromName: string;
  hasPassword: boolean;
  source: 'database' | 'env' | 'none';
  lastVerifiedAt: string | null;
  lastError: string | null;
}

const SMTP_SETTING_KEY = 'gmail_smtp';
const DEFAULT_SMTP_HOST = 'smtp.gmail.com';

function normalizeSmtpHost(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_SMTP_HOST;
  const trimmed = raw.trim().toLowerCase();
  return trimmed || DEFAULT_SMTP_HOST;
}

function normalizeSmtpPort(raw: unknown): number {
  const num = Number(raw);
  return num === 587 ? 587 : 465;
}

function normalizeSmtpPassword(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, '') : '';
}

function computeEnvSmtpFingerprint(host: string, user: string, pass: string, port: number, fromName: string): string {
  return crypto
    .createHash('sha256')
    .update(`${host}|${user}|${pass}|${port}|${fromName}`)
    .digest('hex')
    .slice(0, 16);
}

function getSmtpSettings(): { settings: SmtpSettingsStored; source: 'database' | 'env' | 'none' } {
  const row = db
    .prepare('SELECT value_json FROM app_settings WHERE key = ?')
    .get(SMTP_SETTING_KEY) as { value_json: string } | undefined;

  const envHost = normalizeSmtpHost(process.env.SMTP_HOST || process.env.GMAIL_SMTP_HOST || DEFAULT_SMTP_HOST);
  const envUser = (process.env.GMAIL_SMTP_USER || process.env.SMTP_USER || '').trim();
  const envPass = normalizeSmtpPassword(process.env.GMAIL_SMTP_APP_PASSWORD || process.env.SMTP_PASS || '');
  const envFromName = (process.env.GMAIL_SMTP_FROM_NAME || process.env.SMTP_FROM_NAME || 'WELL SPA').trim() || 'WELL SPA';
  const envPort = normalizeSmtpPort(process.env.GMAIL_SMTP_PORT || process.env.SMTP_PORT || 465);
  const envFingerprint = computeEnvSmtpFingerprint(envHost, envUser, envPass, envPort, envFromName);

  if (row) {
    try {
      const parsed = JSON.parse(row.value_json) as Partial<SmtpSettingsStored>;
      const isStaleEnvSnapshot =
        parsed.fromEnv === true &&
        Boolean(envUser && envPass) &&
        parsed.envFingerprint !== envFingerprint;

      if (!isStaleEnvSnapshot) {
        const smtpUser = typeof parsed.smtpUser === 'string' ? parsed.smtpUser.trim() : '';
        const smtpAppPassword = normalizeSmtpPassword(parsed.smtpAppPassword);
        return {
          settings: {
            enabled: parsed.enabled !== false,
            host: normalizeSmtpHost(parsed.host),
            port: normalizeSmtpPort(parsed.port),
            smtpUser,
            smtpAppPassword,
            fromName: (typeof parsed.fromName === 'string' && parsed.fromName.trim()) || 'WELL SPA',
            lastVerifiedAt: typeof parsed.lastVerifiedAt === 'string' ? parsed.lastVerifiedAt : null,
            lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
            fromEnv: parsed.fromEnv === true,
            envFingerprint: typeof parsed.envFingerprint === 'string' ? parsed.envFingerprint : undefined,
          },
          source: smtpUser && smtpAppPassword ? (parsed.fromEnv === true ? 'env' : 'database') : 'none',
        };
      }
    } catch {
      // Fallback to env defaults below
    }
  }

  return {
    settings: {
      enabled: Boolean(envUser && envPass),
      host: envHost,
      port: envPort,
      smtpUser: envUser,
      smtpAppPassword: envPass,
      fromName: envFromName,
      lastVerifiedAt: null,
      lastError: null,
      fromEnv: Boolean(envUser && envPass),
      envFingerprint: envUser && envPass ? envFingerprint : undefined,
    },
    source: envUser && envPass ? 'env' : 'none',
  };
}

function getSafeSmtpStatus(): SafeSmtpStatus {
  const { settings, source } = getSmtpSettings();
  const hasPassword = Boolean(settings.smtpAppPassword);
  const configured = Boolean(settings.smtpUser && hasPassword);
  return {
    configured,
    enabled: configured && settings.enabled,
    host: settings.host,
    port: settings.port,
    secure: settings.port === 465,
    smtpUser: settings.smtpUser,
    fromName: settings.fromName,
    hasPassword,
    source,
    lastVerifiedAt: settings.lastVerifiedAt,
    lastError: settings.lastError,
  };
}

function saveSmtpSettings(next: SmtpSettingsStored): void {
  const now = new Date().toISOString();
  db.prepare('INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
    SMTP_SETTING_KEY,
    JSON.stringify({
      ...next,
      host: normalizeSmtpHost(next.host),
      port: normalizeSmtpPort(next.port),
      smtpAppPassword: normalizeSmtpPassword(next.smtpAppPassword),
    }),
    now,
  );
}

function clearSmtpSettings(): void {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(SMTP_SETTING_KEY);
}

function formatSmtpError(err: unknown, host = DEFAULT_SMTP_HOST): string {
  const msg = err instanceof Error ? err.message : String(err ?? 'SMTP connection failed');
  if (/535|Username and Password not accepted|BadCredentials|Invalid login|Authentication unsuccessful/i.test(msg)) {
    if (host === DEFAULT_SMTP_HOST) {
      return 'Gmail rejected the SMTP login. Enable 2-Step Verification on the Google account and use a 16-character Gmail App Password.';
    }
    return `SMTP server (${host}) rejected the login credentials. Verify the email, password, and that SMTP AUTH is enabled for this mailbox.`;
  }
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ESOCKET/i.test(msg)) {
    return `Unable to reach ${host}. Check network connectivity or try port 587 (STARTTLS).`;
  }
  return msg;
}

function createSmtpTransporter(settings: SmtpSettingsStored) {
  const host = normalizeSmtpHost(settings.host);
  const port = normalizeSmtpPort(settings.port);
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port === 587,
    auth: {
      user: settings.smtpUser.trim(),
      pass: normalizeSmtpPassword(settings.smtpAppPassword),
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 12000,
  });
}

async function sendViaGmailSmtp(params: {
  to: string;
  subject: string;
  text: string;
}): Promise<{ delivered: boolean; messageId?: string }> {
  const { settings } = getSmtpSettings();
  if (!settings.enabled || !settings.smtpUser || !settings.smtpAppPassword) {
    return { delivered: false };
  }
  const to = params.to.trim();
  if (!to.includes('@')) {
    return { delivered: false };
  }
  const safeFromName = settings.fromName.replace(/[\r\n"]/g, ' ').trim() || 'WELL SPA';
  const transporter = createSmtpTransporter(settings);
  try {
    const info = await transporter.sendMail({
      from: `"${safeFromName}" <${settings.smtpUser}>`,
      to,
      subject: params.subject,
      text: params.text,
    });
    saveSmtpSettings({
      ...settings,
      lastVerifiedAt: new Date().toISOString(),
      lastError: null,
    });
    return { delivered: true, messageId: info.messageId };
  } catch (err) {
    const message = formatSmtpError(err, settings.host);
    saveSmtpSettings({
      ...settings,
      lastError: message,
    });
    throw new Error(message);
  }
}

async function triggerNotificationForEvent(params: {
  ownerId: string;
  eventKey: NotificationRule['eventKey'];
  appointment: Appointment;
  studioName: string;
}): Promise<void> {
  const rules = getCollection<NotificationRule>('notificationRules');
  const matchingRule = rules.find((r) => r.eventKey === params.eventKey && r.enabled);
  if (!matchingRule) return;

  const client = getRecord<Client>('clients', params.appointment.clientId);
  if (client && !client.smsOptIn && !client.emailOptIn) return;

  const vars: Record<string, string> = {
    clientName: params.appointment.clientName,
    serviceName: params.appointment.serviceName,
    therapistName: params.appointment.staffName,
    roomName: params.appointment.roomName,
    dateTime: `${params.appointment.date} at ${params.appointment.startTime}`,
    studioName: params.studioName,
    creditsRemaining: String(client?.creditsRemaining ?? 0),
    tierName: client?.membershipTierName ?? 'Membership',
  };

  const channels = resolveNotificationChannels(
    matchingRule.channel,
    params.appointment.clientEmail,
    params.appointment.clientPhone,
    client ? client.emailOptIn : true,
    client ? client.smsOptIn : true,
  );
  if (channels.length === 0) return;

  const isImmediate =
    params.eventKey === 'booking_confirmed' || params.eventKey === 'post_visit_rebook';
  const now = new Date().toISOString();
  let deliveredCount = 0;

  for (const channel of channels) {
    const recipientContact =
      channel === 'SMS'
        ? params.appointment.clientPhone || params.appointment.clientEmail
        : params.appointment.clientEmail || params.appointment.clientPhone;
    const logId = makeId('log');
    const subject = renderNotificationTemplate(matchingRule.subjectTemplate, vars);
    const messageBody = renderNotificationTemplate(matchingRule.bodyTemplate, vars);

    let status: NotificationLog['status'] = isImmediate ? 'sent' : 'scheduled';
    let sentAtLabel = isImmediate ? nowTimeLabel() : 'Queued';

    if (isImmediate && channel === 'Email' && recipientContact.includes('@')) {
      try {
        const smtpResult = await sendViaGmailSmtp({
          to: recipientContact,
          subject,
          text: messageBody,
        });
        if (smtpResult.delivered) {
          sentAtLabel = `${nowTimeLabel()} · SMTP`;
        }
      } catch {
        status = 'failed';
        sentAtLabel = 'SMTP Failed';
      }
    }

    if (status === 'sent') {
      deliveredCount += 1;
    }

    const logPayload: NotificationLog = {
      id: logId,
      ownerId: params.ownerId,
      memberUids: [params.ownerId],
      ruleId: matchingRule.id,
      eventKey: params.eventKey,
      appointmentId: params.appointment.id,
      clientId: params.appointment.clientId,
      clientName: params.appointment.clientName,
      recipientContact,
      channel,
      subject,
      messageBody,
      status,
      scheduledFor:
        params.eventKey === 'reminder_24h'
          ? `${params.appointment.date} · 24h prior`
          : `${params.appointment.date} · ${params.appointment.startTime}`,
      sentAtLabel,
      createdAt: now,
      updatedAt: now,
    };
    saveRecord('notificationLogs', logId, logPayload as unknown as Record<string, unknown>);
  }

  if (isImmediate && deliveredCount > 0) {
    saveRecord('notificationRules', matchingRule.id, {
      ...matchingRule,
      sentCount: matchingRule.sentCount + deliveredCount,
    });
  }
}

async function getBackendDatabaseStatus() {
  let sqliteConnected = false;
  let usersCount = 0;
  let studiosCount = 0;
  let recordsCount = 0;
  let auditLogsCount = 0;
  let dbSizeBytes = 0;

  try {
    const ping = db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    sqliteConnected = ping?.ok === 1;
    usersCount = (db.prepare('SELECT COUNT(*) AS c FROM app_users').get() as { c: number }).c;
    studiosCount = (db.prepare('SELECT COUNT(*) AS c FROM studios').get() as { c: number }).c;
    recordsCount = (db.prepare('SELECT COUNT(*) AS c FROM studio_records').get() as { c: number }).c;
    auditLogsCount = (db.prepare('SELECT COUNT(*) AS c FROM auth_audit_logs').get() as { c: number }).c;
    const files = [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`];
    for (const filePath of files) {
      if (fs.existsSync(filePath)) {
        dbSizeBytes += fs.statSync(filePath).size;
      }
    }
  } catch {
    sqliteConnected = false;
  }

  const smtpStatus = getSafeSmtpStatus();

  return {
    ok: sqliteConnected,
    mode: 'independent_sqlite' as const,
    checkedAt: new Date().toISOString(),
    sqlite: {
      connected: sqliteConnected,
      engine: 'Independent SQLite (WAL)',
      usersCount,
      studiosCount,
      recordsCount,
      auditLogsCount,
      dbSizeBytes,
    },
    smtp: {
      configured: smtpStatus.configured,
      enabled: smtpStatus.enabled,
      host: smtpStatus.host,
      port: smtpStatus.port,
      lastError: smtpStatus.lastError,
    },
  };
}

const BACKUP_ALLOWED_COLLECTIONS = [
  'rooms',
  'services',
  'staff',
  'membershipTiers',
  'clients',
  'appointments',
  'notificationRules',
  'notificationLogs',
  'creditDeductions',
] as const;

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', verifyMutationCsrf);

  app.get('/api/health', async (_req: Request, res: Response) => {
    const status = await getBackendDatabaseStatus();
    res.status(status.ok ? 200 : 503).json(status);
  });

  app.get('/api/database/status', async (_req: Request, res: Response) => {
    const status = await getBackendDatabaseStatus();
    res.status(status.ok ? 200 : 503).json(status);
  });

  app.get(
    '/api/database/backup',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res: Response) => {
      const studioRow = db
        .prepare('SELECT data_json FROM studios WHERE id = ?')
        .get(SHARED_STUDIO_ID) as { data_json: string } | undefined;
      const studio = studioRow ? (JSON.parse(studioRow.data_json) as Studio) : null;
      const collections: Record<string, Array<Record<string, unknown>>> = {};
      for (const col of BACKUP_ALLOWED_COLLECTIONS) {
        const items = getCollection<Record<string, unknown> & { id: string }>(col);
        collections[col] =
          col === 'clients'
            ? items.map((item) => stripClientPassword(item as unknown as StoredClient) as unknown as Record<string, unknown>)
            : items;
      }
      recordAuditLog(
        'database_backup',
        req.sessionUser!.email,
        getClientIp(req),
        `Exported independent SQLite backup (${Object.values(collections).reduce((s, arr) => s + arr.length, 0)} records)`,
      );
      res.json({
        format: 'wellspa-independent-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        studio,
        collections,
      });
    },
  );

  app.post(
    '/api/database/restore',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res: Response) => {
      const body = req.body as {
        format?: string;
        studio?: Studio | null;
        collections?: Record<string, unknown>;
      };
      if (body.format !== 'wellspa-independent-backup' || !body.collections || typeof body.collections !== 'object') {
        res.status(400).json({ error: 'Invalid backup file format. Export a valid WELL SPA JSON backup first.' });
        return;
      }
      const now = new Date().toISOString();
      let restoredCount = 0;

      // Preserve existing client password hashes when restoring matching client records
      const existingClientHashes = new Map<string, string>();
      for (const existingClient of getCollection<StoredClient>('clients')) {
        if (existingClient.id && existingClient.passwordHash) {
          existingClientHashes.set(existingClient.id, existingClient.passwordHash);
        }
      }

      db.exec('BEGIN IMMEDIATE');
      try {
        if (body.studio && typeof body.studio === 'object' && !Array.isArray(body.studio)) {
          db.prepare('INSERT OR REPLACE INTO studios (id, data_json, updated_at) VALUES (?, ?, ?)').run(
            SHARED_STUDIO_ID,
            JSON.stringify({ ...body.studio, id: SHARED_STUDIO_ID, updatedAt: now }),
            now,
          );
        }
        const delStmt = db.prepare('DELETE FROM studio_records WHERE collection = ?');
        const insStmt = db.prepare(
          'INSERT OR REPLACE INTO studio_records (collection, id, data_json, updated_at) VALUES (?, ?, ?, ?)',
        );
        for (const col of BACKUP_ALLOWED_COLLECTIONS) {
          const arr = body.collections[col];
          if (!Array.isArray(arr)) continue;
          delStmt.run(col);
          for (const rawItem of arr) {
            if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
            const itemObj = { ...(rawItem as Record<string, unknown>) };
            const itemId = typeof itemObj.id === 'string' && itemObj.id.trim() ? itemObj.id.trim() : makeId(col.slice(0, 3));
            if (col === 'clients' && !itemObj.passwordHash && existingClientHashes.has(itemId)) {
              itemObj.passwordHash = existingClientHashes.get(itemId);
            }
            insStmt.run(col, itemId, JSON.stringify({ ...itemObj, id: itemId, updatedAt: now }), now);
            restoredCount += 1;
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Unable to restore backup into SQLite.',
        });
        return;
      }

      recordAuditLog(
        'database_restore',
        req.sessionUser!.email,
        getClientIp(req),
        `Restored ${restoredCount} record(s) from JSON backup`,
      );
      emitStudioEvent('database-restore');
      res.json({ ok: true, restoredCount });
    },
  );

  app.get(
    '/api/security/audit-logs',
    requireAuth,
    requireAdmin,
    (_req: AuthedRequest, res: Response) => {
      const logs = db
        .prepare(
          'SELECT id, event_type as eventType, actor_email as actorEmail, ip_address as ipAddress, details, created_at as createdAt FROM auth_audit_logs ORDER BY created_at DESC LIMIT 50',
        )
        .all();
      res.json({ logs });
    },
  );

  app.get('/api/auth/session', (req: AuthedRequest, res: Response) => {
    const token = extractToken(req);

    if (!token) {
      res.json({
        user: null,
        primaryAdminEmail: getEnvAdminCredentials()?.email ?? PRIMARY_ADMIN_EMAIL,
        sessionExpiresAt: null,
      });
      return;
    }

    const payload = verifySessionToken(token);
    if (!payload) {
      res.json({
        user: null,
        primaryAdminEmail: getEnvAdminCredentials()?.email ?? PRIMARY_ADMIN_EMAIL,
        sessionExpiresAt: null,
        expired: true,
      });
      return;
    }

    const userRow = db.prepare('SELECT * FROM app_users WHERE id = ?').get(payload.uid) as unknown as
      | DbUserRow
      | undefined;

    if (
      !userRow ||
      userRow.active !== 1 ||
      (payload.ptag && payload.ptag !== passwordTag(userRow.password_hash))
    ) {
      res.json({
        user: null,
        primaryAdminEmail: getEnvAdminCredentials()?.email ?? PRIMARY_ADMIN_EMAIL,
        sessionExpiresAt: null,
      });
      return;
    }

    res.json({
      user: rowToSessionUser(userRow),
      primaryAdminEmail: getEnvAdminCredentials()?.email ?? PRIMARY_ADMIN_EMAIL,
      sessionExpiresAt: payload.exp,
    });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const body = req.body as { email?: string; password?: string };
    const email = (body.email ?? '').trim().toLowerCase();
    const password = body.password ?? '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const ip = getClientIp(req);
    const retryAfterSec = checkLoginRateLimit(ip, email);
    if (retryAfterSec > 0) {
      const waitMins = Math.max(1, Math.ceil(retryAfterSec / 60));
      recordAuditLog('login_rate_limited', email, ip, 'Temporarily locked after repeated failed attempts');
      res.status(429).json({
        error: `Too many failed sign-in attempts. Please wait ${waitMins} minute${waitMins === 1 ? '' : 's'} before trying again.`,
      });
      return;
    }

    // Optional server-side environment admin override (process.env.ADMIN_PASSWORD)
    const envAdmin = getEnvAdminCredentials();
    if (envAdmin && email === envAdmin.email) {
      if (constantTimeStringEqual(password, envAdmin.password)) {
        clearLoginFailures(ip, email);
        let adminRow = db
          .prepare('SELECT * FROM app_users WHERE lower(email) = ?')
          .get(email) as unknown as DbUserRow | undefined;
        const now = new Date().toISOString();
        const envHash = hashPassword(envAdmin.password);
        if (!adminRow) {
          const uid = makeId('usr');
          db.prepare(
            `INSERT INTO app_users (
              id, email, full_name, password_hash, role, is_primary, active,
              permissions_json, created_by_uid, created_by_email, created_at, updated_at
            ) VALUES (?, ?, 'WELL SPA Administrator', ?, 'admin', 1, 1, ?, 'env_admin', ?, ?, ?)`,
          ).run(uid, email, envHash, JSON.stringify(ALL_PERMISSIONS), email, now, now);
          adminRow = db.prepare('SELECT * FROM app_users WHERE id = ?').get(uid) as unknown as DbUserRow;
        } else if (
          adminRow.created_by_uid === 'firestore_admin' ||
          adminRow.created_by_uid === 'firebase_sync' ||
          adminRow.active !== 1 ||
          adminRow.role !== 'admin'
        ) {
          db.prepare(
            `UPDATE app_users
             SET password_hash = ?, role = 'admin', is_primary = 1, active = 1,
                 permissions_json = ?, created_by_uid = 'env_admin', updated_at = ?
             WHERE id = ?`,
          ).run(envHash, JSON.stringify(ALL_PERMISSIONS), now, adminRow.id);
          adminRow = db.prepare('SELECT * FROM app_users WHERE id = ?').get(adminRow.id) as unknown as DbUserRow;
        }
        ensureProductionStudioInitialized(adminRow.id);
        const { token, expiresAt } = signSessionToken(adminRow.id, passwordTag(adminRow.password_hash));
        recordAuditLog('login_success', email, ip, 'Signed in as administrator');
        clearSessionCookie(req, res, 'wellspa_client_session');
        setSessionCookie(req, res, 'wellspa_session', token);
        res.json({
          accountType: 'staff',
          token,
          sessionExpiresAt: expiresAt,
          user: rowToSessionUser(adminRow),
        });
        return;
      } else {
        recordLoginFailure(ip, email);
        recordAuditLog('login_failed', email, ip, 'Invalid administrator password');
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }
    }

    const userRow = db
      .prepare('SELECT * FROM app_users WHERE lower(email) = ?')
      .get(email) as unknown as DbUserRow | undefined;

    if (userRow && userRow.created_by_uid !== 'firestore_admin' && userRow.created_by_uid !== 'firebase_sync') {
      if (!verifyPassword(password, userRow.password_hash)) {
        recordLoginFailure(ip, email);
        recordAuditLog('login_failed', email, ip, 'Invalid password');
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }

      if (userRow.active !== 1) {
        recordLoginFailure(ip, email);
        recordAuditLog('login_blocked', email, ip, 'Sign-in attempt on suspended account');
        res.status(403).json({ error: 'This account has been deactivated by the administrator.' });
        return;
      }

      clearLoginFailures(ip, email);
      ensureProductionStudioInitialized(userRow.id);
      const { token, expiresAt } = signSessionToken(userRow.id, passwordTag(userRow.password_hash));

      recordAuditLog('login_success', email, ip, `Signed in (${userRow.role})`);
      clearSessionCookie(req, res, 'wellspa_client_session');
      setSessionCookie(req, res, 'wellspa_session', token);
      res.json({
        accountType: 'staff',
        token,
        sessionExpiresAt: expiresAt,
        user: rowToSessionUser(userRow),
      });
      return;
    }

    // Check registered client accounts if no staff/admin user matched
    const allClients = getCollection<StoredClient>('clients');
    const matchedClient = allClients.find(
      (c) =>
        c.email.trim().toLowerCase() === email &&
        typeof c.passwordHash === 'string' &&
        c.passwordHash.length > 0,
    );

    if (!matchedClient || !matchedClient.passwordHash) {
      verifyPassword(password, DUMMY_PASSWORD_HASH);
      recordLoginFailure(ip, email);
      recordAuditLog('login_failed', email, ip, 'Account not found or no password set');
      if (!getEnvAdminCredentials() && !hasClaimedLocalAdmin()) {
        res.status(401).json({
          error:
            'Administrator password is not configured yet. Add ADMIN_PASSWORD (and optional ADMIN_EMAIL) in Settings → Secrets, then sign in.',
        });
        return;
      }
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    if (!verifyPassword(password, matchedClient.passwordHash)) {
      recordLoginFailure(ip, email);
      recordAuditLog('login_failed', email, ip, 'Invalid client password');
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    clearLoginFailures(ip, email);
    const { token: clientToken, expiresAt } = signClientSessionToken(
      matchedClient.id,
      passwordTag(matchedClient.passwordHash),
    );
    recordAuditLog('client_login_success', email, ip, 'Client portal sign-in');
    clearSessionCookie(req, res, 'wellspa_session');
    setSessionCookie(req, res, 'wellspa_client_session', clientToken);
    res.json({
      accountType: 'client',
      clientToken,
      sessionExpiresAt: expiresAt,
      client: sanitizeClientProfile(matchedClient),
    });
  });

  app.post('/api/auth/change-password', requireAuth, (req: AuthedRequest, res: Response) => {
    const actor = req.sessionUser!;
    const body = req.body as { currentPassword?: string; newPassword?: string };
    const currentPassword = body.currentPassword ?? '';
    const newPassword = body.newPassword ?? '';

    if (!currentPassword || !newPassword) {
      res.status(400).json({ error: 'Current password and new password are required.' });
      return;
    }
    if (newPassword.length < 8) {
      res.status(400).json({ error: 'New password must be at least 8 characters.' });
      return;
    }
    if (newPassword === currentPassword) {
      res.status(400).json({ error: 'New password must be different from your current password.' });
      return;
    }

    const userRow = db.prepare('SELECT * FROM app_users WHERE id = ?').get(actor.uid) as unknown as
      | DbUserRow
      | undefined;
    if (!userRow) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }

    if (!verifyPassword(currentPassword, userRow.password_hash)) {
      recordAuditLog('password_change_failed', actor.email, getClientIp(req), 'Incorrect current password');
      res.status(401).json({ error: 'Current password is incorrect.' });
      return;
    }

    const now = new Date().toISOString();
    const nextHash = hashPassword(newPassword);
    db.prepare('UPDATE app_users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
      nextHash,
      now,
      actor.uid,
    );

    const oldToken = extractToken(req);
    revokeSessionToken(oldToken, req.sessionExpiresAt);
    const { token, expiresAt } = signSessionToken(actor.uid, passwordTag(nextHash));
    setSessionCookie(req, res, 'wellspa_session', token);
    recordAuditLog(
      'password_changed',
      actor.email,
      getClientIp(req),
      'Rotated account password and invalidated prior sessions',
    );
    res.json({ ok: true, token, sessionExpiresAt: expiresAt });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const token = extractToken(req);
    if (token) {
      const payload = verifySessionToken(token);
      revokeSessionToken(token, payload?.exp);
      if (payload?.uid) {
        const userRow = db.prepare('SELECT email FROM app_users WHERE id = ?').get(payload.uid) as
          | { email: string }
          | undefined;
        if (userRow?.email) {
          recordAuditLog('logout', userRow.email, getClientIp(req), 'Signed out');
        }
      }
    }
    clearSessionCookie(req, res, 'wellspa_session');
    res.json({ ok: true });
  });

  // User Access & Permission Management
  app.get(
    '/api/users',
    requireAuth,
    requireAnyPermission('users'),
    (_req: AuthedRequest, res: Response) => {
      const rows = db
        .prepare('SELECT * FROM app_users ORDER BY is_primary DESC, full_name ASC')
        .all() as unknown as DbUserRow[];
      res.json({ users: rows.map(rowToAuthorizedUser) });
    },
  );

  app.post(
    '/api/users',
    requireAuth,
    requireAnyPermission('users'),
    (req: AuthedRequest, res: Response) => {
      const actor = req.sessionUser!;
      const body = req.body as {
        email?: string;
        fullName?: string;
        password?: string;
        role?: AuthorizedUserRole;
        permissions?: Partial<UserPermissions>;
        active?: boolean;
      };

      const email = (body.email ?? '').trim().toLowerCase();
      const fullName = (body.fullName ?? '').trim();
      const password = body.password ?? '';
      const role: AuthorizedUserRole =
        body.role === 'admin' || body.role === 'manager' ? body.role : 'staff';

      if (!email || email.length < 3 || email.length > 120) {
        res.status(400).json({ error: 'Enter a valid email or login ID.' });
        return;
      }
      if (!fullName) {
        res.status(400).json({ error: 'Full name is required.' });
        return;
      }
      if (password.length < 8) {
        res.status(400).json({ error: 'Password must be at least 8 characters.' });
        return;
      }

      const duplicate = db
        .prepare('SELECT id FROM app_users WHERE lower(email) = ?')
        .get(email) as { id: string } | undefined;
      if (duplicate) {
        res.status(409).json({ error: `A user with email "${email}" already exists.` });
        return;
      }

      const uid = makeId('usr');
      const now = new Date().toISOString();
      const permissions = normalizePermissions(body.permissions, role, false);
      const active = body.active === false ? 0 : 1;

      db.prepare(
        `INSERT INTO app_users (
          id, email, full_name, password_hash, role, is_primary, active,
          permissions_json, created_by_uid, created_by_email, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      ).run(
        uid,
        email,
        fullName,
        hashPassword(password),
        role,
        active,
        JSON.stringify(permissions),
        actor.uid,
        actor.email,
        now,
        now,
      );

      const created = db
        .prepare('SELECT * FROM app_users WHERE id = ?')
        .get(uid) as unknown as DbUserRow;
      const createdUserObj = rowToAuthorizedUser(created);
      recordAuditLog('user_created', actor.email, getClientIp(req), `Created ${role} account ${email}`);
      res.status(201).json({ user: createdUserObj });
    },
  );

  app.patch(
    '/api/users/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('users'),
    (req: AuthedRequest, res: Response) => {
      const targetId = String(req.params.id);
      const existing = db.prepare('SELECT * FROM app_users WHERE id = ?').get(targetId) as unknown as
        | DbUserRow
        | undefined;
      if (!existing) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }

      const body = req.body as {
        fullName?: string;
        role?: AuthorizedUserRole;
        permissions?: Partial<UserPermissions>;
        active?: boolean;
        password?: string;
      };

      const isPrimary = existing.is_primary === 1;
      const nextName = body.fullName !== undefined ? body.fullName.trim() : existing.full_name;
      if (!nextName) {
        res.status(400).json({ error: 'Full name cannot be empty.' });
        return;
      }

      const nextRole: AuthorizedUserRole = isPrimary
        ? 'admin'
        : body.role === 'admin' || body.role === 'manager' || body.role === 'staff'
          ? body.role
          : ((existing.role as AuthorizedUserRole) ?? 'staff');

      let currentPerms: unknown = null;
      try {
        currentPerms = JSON.parse(existing.permissions_json);
      } catch {
        currentPerms = null;
      }

      const nextPermissions = isPrimary
        ? { ...ALL_PERMISSIONS }
        : normalizePermissions(body.permissions ?? currentPerms, nextRole, false);

      const nextActive = isPrimary
        ? 1
        : typeof body.active === 'boolean'
          ? body.active
            ? 1
            : 0
          : existing.active;

      let nextPasswordHash = existing.password_hash;
      let nextCreatedByUid = existing.created_by_uid;
      if (body.password !== undefined && body.password !== '') {
        if (body.password.length < 8) {
          res.status(400).json({ error: 'New password must be at least 8 characters.' });
          return;
        }
        nextPasswordHash = hashPassword(body.password);
        if (nextCreatedByUid === 'firestore_admin' || nextCreatedByUid === 'firebase_sync') {
          nextCreatedByUid = req.sessionUser!.uid;
        }
      }

      const now = new Date().toISOString();
      db.prepare(
        `UPDATE app_users
         SET full_name = ?, password_hash = ?, role = ?, active = ?, permissions_json = ?, created_by_uid = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        nextName,
        nextPasswordHash,
        nextRole,
        nextActive,
        JSON.stringify(nextPermissions),
        nextCreatedByUid,
        now,
        targetId,
      );

      const updated = db
        .prepare('SELECT * FROM app_users WHERE id = ?')
        .get(targetId) as unknown as DbUserRow;
      const updatedUserObj = rowToAuthorizedUser(updated);
      recordAuditLog(
        body.password ? 'user_password_reset' : 'user_updated',
        req.sessionUser!.email,
        getClientIp(req),
        body.password ? `Reset password for ${existing.email}` : `Updated role/permissions for ${existing.email}`,
      );
      res.json({ user: updatedUserObj });
    },
  );

  app.delete(
    '/api/users/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('users'),
    (req: AuthedRequest, res: Response) => {
      const targetId = String(req.params.id);
      const existing = db.prepare('SELECT * FROM app_users WHERE id = ?').get(targetId) as unknown as
        | DbUserRow
        | undefined;
      if (!existing) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      if (existing.is_primary === 1) {
        res.status(400).json({ error: 'The primary administrator account cannot be deleted.' });
        return;
      }
      db.prepare('DELETE FROM app_users WHERE id = ?').run(targetId);
      recordAuditLog('user_deleted', req.sessionUser!.email, getClientIp(req), `Removed user ${existing.email}`);
      res.json({ ok: true });
    },
  );

  app.delete(
    '/api/users',
    requireAuth,
    requireAdmin,
    requireAnyPermission('users'),
    (req: AuthedRequest, res: Response) => {
      const result = db.prepare('DELETE FROM app_users WHERE is_primary = 0').run();
      recordAuditLog(
        'users_cleared',
        req.sessionUser!.email,
        getClientIp(req),
        `Removed ${Number(result.changes)} non-primary staff account(s)`,
      );
      res.json({ ok: true, deletedCount: Number(result.changes) });
    },
  );

  // Studio Data Bootstrap & Real-Time Stream
  app.get('/api/studio/bootstrap', requireAuth, (req: AuthedRequest, res: Response) => {
    const user = req.sessionUser!;
    ensureProductionStudioInitialized(user.uid);

    const studioRow = db.prepare('SELECT data_json FROM studios WHERE id = ?').get(SHARED_STUDIO_ID) as
      | { data_json: string }
      | undefined;
    const studio = studioRow ? (JSON.parse(studioRow.data_json) as Studio) : null;

    const rooms = getCollection<SpaRoom>('rooms').sort((a, b) => a.name.localeCompare(b.name));
    const services = getCollection<SpaService>('services').sort((a, b) => a.name.localeCompare(b.name));
    const staff = getCollection<StaffMember>('staff').sort((a, b) => a.name.localeCompare(b.name));
    const membershipTiers = getCollection<MembershipTier>('membershipTiers').sort(
      (a, b) => a.monthlyPrice - b.monthlyPrice,
    );
    const clients = getCollection<StoredClient>('clients')
      .map(stripClientPassword)
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
    const appointments = getCollection<Appointment>('appointments').sort((a, b) =>
      `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`),
    );
    const notificationRules = getCollection<NotificationRule>('notificationRules').sort((a, b) =>
      a.title.localeCompare(b.title),
    );
    const notificationLogs = getCollection<NotificationLog>('notificationLogs').sort((a, b) =>
      b.scheduledFor.localeCompare(a.scheduledFor),
    );
    const creditDeductions = getCollection<CreditDeduction>('creditDeductions').sort((a, b) =>
      (b.createdAt ?? '').localeCompare(a.createdAt ?? ''),
    );

    res.json({
      studio,
      rooms,
      services,
      staff,
      membershipTiers,
      clients,
      appointments,
      notificationRules,
      notificationLogs,
      creditDeductions,
    });
  });

  app.get('/api/studio/events', (req: AuthedRequest, res: Response) => {
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const token = queryToken || extractToken(req);
    if (!token) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const payload = verifySessionToken(token);
    if (!payload) {
      res.status(401).json({ error: 'Session expired.' });
      return;
    }
    const userRow = db.prepare('SELECT id, active, password_hash FROM app_users WHERE id = ?').get(payload.uid) as
      | { id: string; active: number; password_hash: string }
      | undefined;
    if (!userRow || userRow.active !== 1 || (payload.ptag && payload.ptag !== passwordTag(userRow.password_hash))) {
      res.status(401).json({ error: 'Session invalid.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, at: Date.now() })}\n\n`);

    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': keep-alive\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  app.post(
    '/api/studio/clear-simulation',
    requireAuth,
    requireAdmin,
    (req: AuthedRequest, res: Response) => {
      const deletedCount = purgeSimulationRecordsFromSqlite();
      recordAuditLog(
        'clear_simulation',
        req.sessionUser!.email,
        getClientIp(req),
        `Cleared ${deletedCount} sample record(s) from SQLite`,
      );
      emitStudioEvent('clear-simulation');
      res.json({ ok: true, deletedCount });
    },
  );

  // Appointments
  app.post(
    '/api/appointments',
    requireAuth,
    requireAnyPermission('appointments', 'booking_portal'),
    async (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const input = req.body as {
        clientId?: string;
        clientName: string;
        clientEmail: string;
        clientPhone: string;
        serviceId: string;
        staffId: string;
        roomName?: string;
        date: string;
        startTime: string;
        useMembershipCredit: boolean;
        creditsToDeduct?: number;
        notes: string;
      };

      const service = getRecord<SpaService>('services', input.serviceId);
      const member = getRecord<StaffMember>('staff', input.staffId);
      if (!service || !member) {
        res.status(400).json({ error: 'Selected service or therapist was not found.' });
        return;
      }
      if (!input.date || !input.startTime) {
        res.status(400).json({ error: 'Date and time slot are required.' });
        return;
      }
      if (hasTherapistTimeConflict(member.id, input.date, input.startTime, service.durationMinutes)) {
        res.status(409).json({
          error: 'This time slot conflicts with an existing booking for this therapist.',
        });
        return;
      }

      let clientId = input.clientId ?? '';
      let clientRecord = clientId ? getRecord<StoredClient>('clients', clientId) : null;
      if (!clientRecord) {
        const allClients = getCollection<StoredClient>('clients');
        clientRecord =
          allClients.find(
            (c) =>
              input.clientEmail &&
              c.email.toLowerCase() === input.clientEmail.trim().toLowerCase(),
          ) ?? null;
      }

      if (!clientRecord) {
        clientId = makeId('cli');
        const newClient: StoredClient = {
          id: clientId,
          ownerId: user.uid,
          memberUids: [user.uid],
          fullName: input.clientName.trim(),
          email: input.clientEmail.trim(),
          phone: input.clientPhone.trim(),
          notes: '',
          preferredTherapistId: member.id,
          membershipTierId: '',
          membershipTierName: 'No Membership',
          membershipStatus: 'none',
          creditsRemaining: 0,
          nextRenewalDate: '',
          totalVisits: 0,
          lifetimeSpend: 0,
          smsOptIn: true,
          emailOptIn: true,
          createdAt: new Date().toISOString(),
        };
        saveRecord('clients', clientId, newClient as unknown as Record<string, unknown>);
        clientRecord = newClient;
      } else {
        clientId = clientRecord.id;
      }

      const deduction = computeCreditDeduction(
        service.price,
        clientRecord.creditsRemaining,
        input.creditsToDeduct,
        input.useMembershipCredit,
      );
      const appointmentId = makeId('apt');
      const now = new Date().toISOString();
      const newAppointment: Appointment = {
        id: appointmentId,
        ownerId: user.uid,
        memberUids: [user.uid],
        clientId,
        clientName: input.clientName.trim(),
        clientEmail: input.clientEmail.trim(),
        clientPhone: input.clientPhone.trim(),
        serviceId: service.id,
        serviceName: service.name,
        staffId: member.id,
        staffName: member.name,
        roomName: input.roomName?.trim() || member.assignedRoom || 'Unassigned',
        date: input.date,
        startTime: input.startTime,
        durationMinutes: service.durationMinutes,
        price: service.price,
        usedMembershipCredit: deduction.usedMembershipCredit,
        creditsUsed: deduction.creditsUsed,
        amountPaid: deduction.amountPaid,
        status: 'confirmed',
        notes: input.notes.trim(),
        confirmationSent: true,
        reminderSent: false,
        createdAt: now,
        updatedAt: now,
      };

      saveRecord('appointments', appointmentId, newAppointment as unknown as Record<string, unknown>);

      if (deduction.creditsUsed > 0) {
        saveRecord('clients', clientId, {
          ...clientRecord,
          creditsRemaining: Math.max(0, clientRecord.creditsRemaining - deduction.creditsUsed),
        });
      }

      const studioRow = db.prepare('SELECT data_json FROM studios WHERE id = ?').get(SHARED_STUDIO_ID) as
        | { data_json: string }
        | undefined;
      const studioName = studioRow
        ? ((JSON.parse(studioRow.data_json) as Studio).name ?? 'WELL SPA')
        : 'WELL SPA';

      await triggerNotificationForEvent({
        ownerId: user.uid,
        eventKey: 'booking_confirmed',
        appointment: newAppointment,
        studioName,
      });
      await triggerNotificationForEvent({
        ownerId: user.uid,
        eventKey: 'reminder_24h',
        appointment: newAppointment,
        studioName,
      });

      res.status(201).json({ appointmentId });
    },
  );

  app.patch(
    '/api/appointments/:id/status',
    requireAuth,
    requireAnyPermission('appointments'),
    async (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const aptId = String(req.params.id);
      const existing = getRecord<Appointment>('appointments', aptId);
      if (!existing) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }

      const body = req.body as { status?: AppointmentStatus };
      const status = body.status;
      const VALID_STATUSES: AppointmentStatus[] = [
        'confirmed',
        'checked_in',
        'in_progress',
        'completed',
        'cancelled',
        'no_show',
      ];
      if (!status || !VALID_STATUSES.includes(status)) {
        res.status(400).json({ error: 'A valid appointment status is required.' });
        return;
      }
      if (existing.status === status) {
        res.json({ ok: true, alreadyUpdated: true });
        return;
      }
      if (existing.status === 'cancelled' || existing.status === 'completed' || existing.status === 'no_show') {
        res.status(400).json({
          error: `Cannot change status of an appointment that is already ${existing.status.replace('_', ' ')}.`,
        });
        return;
      }

      saveRecord('appointments', aptId, { ...existing, status });

      if (status === 'completed') {
        const client = getRecord<StoredClient>('clients', existing.clientId);
        if (client) {
          const paidAmount =
            typeof existing.amountPaid === 'number'
              ? existing.amountPaid
              : existing.usedMembershipCredit
                ? 0
                : existing.price;
          saveRecord('clients', client.id, {
            ...client,
            totalVisits: client.totalVisits + 1,
            lifetimeSpend: client.lifetimeSpend + paidAmount,
          });
        }
        const studioRow = db.prepare('SELECT data_json FROM studios WHERE id = ?').get(SHARED_STUDIO_ID) as
          | { data_json: string }
          | undefined;
        const studioName = studioRow
          ? ((JSON.parse(studioRow.data_json) as Studio).name ?? 'WELL SPA')
          : 'WELL SPA';
        await triggerNotificationForEvent({
          ownerId: user.uid,
          eventKey: 'post_visit_rebook',
          appointment: { ...existing, status },
          studioName,
        });
      }

      if (status === 'cancelled') {
        const refundCredits =
          typeof existing.creditsUsed === 'number'
            ? existing.creditsUsed
            : existing.usedMembershipCredit
              ? 1
              : 0;
        if (refundCredits > 0) {
          const client = getRecord<StoredClient>('clients', existing.clientId);
          if (client) {
            saveRecord('clients', client.id, {
              ...client,
              creditsRemaining: client.creditsRemaining + refundCredits,
            });
          }
        }
      }

      res.json({ ok: true });
    },
  );

  app.patch(
    '/api/appointments/:id',
    requireAuth,
    requireAnyPermission('appointments'),
    (req: AuthedRequest, res: Response) => {
      const aptId = String(req.params.id);
      const existing = getRecord<Appointment>('appointments', aptId);
      if (!existing) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }
      if (existing.status === 'completed' || existing.status === 'cancelled' || existing.status === 'no_show') {
        res.status(400).json({
          error: `Cannot edit an appointment that is already ${existing.status.replace('_', ' ')}.`,
        });
        return;
      }

      const updates = req.body as {
        serviceId?: string;
        staffId?: string;
        staffName?: string;
        roomName?: string;
        date?: string;
        startTime?: string;
        notes?: string;
      };

      let nextServiceId = existing.serviceId;
      let nextServiceName = existing.serviceName;
      let nextDuration = existing.durationMinutes;
      let nextPrice = existing.price;
      let nextAmountPaid = existing.amountPaid;

      if (typeof updates.serviceId === 'string' && updates.serviceId.trim() && updates.serviceId !== existing.serviceId) {
        const svc = getRecord<SpaService>('services', updates.serviceId.trim());
        if (!svc) {
          res.status(400).json({ error: 'Selected treatment service was not found.' });
          return;
        }
        nextServiceId = svc.id;
        nextServiceName = svc.name;
        nextDuration = svc.durationMinutes;
        nextPrice = svc.price;
        const creditsUsed =
          typeof existing.creditsUsed === 'number'
            ? existing.creditsUsed
            : existing.usedMembershipCredit
              ? existing.price
              : 0;
        nextAmountPaid = Math.max(0, nextPrice - creditsUsed);
      }

      let nextStaffId = existing.staffId;
      let nextStaffName = existing.staffName;
      let nextRoomName = typeof updates.roomName === 'string' && updates.roomName.trim()
        ? updates.roomName.trim().slice(0, 120)
        : existing.roomName;

      if (typeof updates.staffId === 'string' && updates.staffId.trim()) {
        const member = getRecord<StaffMember>('staff', updates.staffId.trim());
        if (!member) {
          res.status(400).json({ error: 'Selected therapist was not found.' });
          return;
        }
        nextStaffId = member.id;
        nextStaffName = member.name;
        if (!updates.roomName && member.assignedRoom) {
          nextRoomName = member.assignedRoom;
        }
      }

      const nextDate = typeof updates.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(updates.date.trim())
        ? updates.date.trim()
        : existing.date;
      const nextStartTime =
        typeof updates.startTime === 'string' && /^\d{2}:\d{2}$/.test(updates.startTime.trim())
          ? updates.startTime.trim()
          : existing.startTime;

      const startMins = timeToMinutes(nextStartTime);
      if (startMins < 6 * 60 || startMins > 23 * 60 + 45) {
        res.status(400).json({ error: 'Start time must be between 06:00 and 23:45.' });
        return;
      }

      if (hasTherapistTimeConflict(nextStaffId, nextDate, nextStartTime, nextDuration, aptId)) {
        res.status(409).json({
          error: 'This time slot conflicts with an existing booking for the selected therapist.',
        });
        return;
      }

      const nextNotes =
        typeof updates.notes === 'string' ? updates.notes.trim().slice(0, 1000) : existing.notes;

      saveRecord('appointments', aptId, {
        ...existing,
        serviceId: nextServiceId,
        serviceName: nextServiceName,
        durationMinutes: nextDuration,
        price: nextPrice,
        amountPaid: nextAmountPaid,
        staffId: nextStaffId,
        staffName: nextStaffName,
        roomName: nextRoomName,
        date: nextDate,
        startTime: nextStartTime,
        notes: nextNotes,
      });
      res.json({ ok: true });
    },
  );

  // Rooms / Suites
  app.post(
    '/api/rooms',
    requireAuth,
    requireAnyPermission('staff'),
    (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const body = req.body as { name?: string; roomType?: string; notes?: string };
      const name = (body.name ?? '').trim();
      if (!name) {
        res.status(400).json({ error: 'Room name is required.' });
        return;
      }
      const existingRooms = getCollection<SpaRoom>('rooms');
      if (existingRooms.some((r) => r.name.trim().toLowerCase() === name.toLowerCase())) {
        res.status(409).json({ error: 'A room with this name already exists.' });
        return;
      }
      const id = makeId('room');
      const now = new Date().toISOString();
      const room: SpaRoom = {
        id,
        ownerId: user.uid,
        memberUids: [user.uid],
        name,
        roomType: (body.roomType ?? 'Treatment Suite').trim() || 'Treatment Suite',
        active: true,
        notes: (body.notes ?? '').trim(),
        createdAt: now,
        updatedAt: now,
      };
      saveRecord('rooms', id, room as unknown as Record<string, unknown>);
      res.status(201).json({ room });
    },
  );

  app.patch(
    '/api/rooms/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('staff'),
    (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<SpaRoom>('rooms', id);
      if (!existing) {
        res.status(404).json({ error: 'Room not found.' });
        return;
      }
      const body = req.body as { name?: string; roomType?: string; active?: boolean; notes?: string };
      const nextName = body.name !== undefined ? body.name.trim() : existing.name;
      if (!nextName) {
        res.status(400).json({ error: 'Room name cannot be empty.' });
        return;
      }
      const allRooms = getCollection<SpaRoom>('rooms');
      if (
        allRooms.some(
          (r) => r.id !== id && r.name.trim().toLowerCase() === nextName.toLowerCase(),
        )
      ) {
        res.status(409).json({ error: 'Another room with this name already exists.' });
        return;
      }

      const updated: SpaRoom = {
        ...existing,
        name: nextName,
        roomType: body.roomType !== undefined ? body.roomType.trim() || 'Treatment Suite' : existing.roomType,
        active: typeof body.active === 'boolean' ? body.active : existing.active,
        notes: body.notes !== undefined ? body.notes.trim() : existing.notes,
      };
      saveRecord('rooms', id, updated as unknown as Record<string, unknown>);

      if (nextName !== existing.name) {
        const allStaff = getCollection<StaffMember>('staff');
        for (const member of allStaff) {
          if (member.assignedRoomId === id || member.assignedRoom === existing.name) {
            saveRecord('staff', member.id, {
              ...member,
              assignedRoomId: id,
              assignedRoom: nextName,
            });
          }
        }
      }

      res.json({ room: updated });
    },
  );

  app.delete(
    '/api/rooms/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('staff'),
    (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<SpaRoom>('rooms', id);
      if (!existing) {
        res.status(404).json({ error: 'Room not found.' });
        return;
      }
      deleteRecord('rooms', id);
      const allStaff = getCollection<StaffMember>('staff');
      for (const member of allStaff) {
        if (member.assignedRoomId === id || member.assignedRoom === existing.name) {
          saveRecord('staff', member.id, {
            ...member,
            assignedRoomId: '',
            assignedRoom: 'Unassigned',
          });
        }
      }
      res.json({ ok: true });
    },
  );

  // Staff
  app.post(
    '/api/staff',
    requireAuth,
    requireAnyPermission('staff'),
    (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const input = req.body as Omit<StaffMember, 'id' | 'ownerId' | 'memberUids' | 'onDuty'>;
      const rooms = getCollection<SpaRoom>('rooms');
      let resolvedRoomId = input.assignedRoomId ?? '';
      let resolvedRoomName = (input.assignedRoom ?? '').trim();
      if (resolvedRoomId) {
        const room = rooms.find((r) => r.id === resolvedRoomId);
        if (room) resolvedRoomName = room.name;
      } else if (resolvedRoomName && resolvedRoomName !== 'Unassigned') {
        const matched = rooms.find((r) => r.name.toLowerCase() === resolvedRoomName.toLowerCase());
        if (matched) resolvedRoomId = matched.id;
      }
      if (!resolvedRoomName) {
        resolvedRoomName = 'Unassigned';
      }

      const id = makeId('stf');
      const now = new Date().toISOString();
      const record: StaffMember = {
        id,
        ownerId: user.uid,
        memberUids: [user.uid],
        ...input,
        assignedRoomId: resolvedRoomId,
        assignedRoom: resolvedRoomName,
        onDuty: true,
        createdAt: now,
        updatedAt: now,
      };
      saveRecord('staff', id, record as unknown as Record<string, unknown>);
      res.status(201).json({ staff: record });
    },
  );

  app.patch(
    '/api/staff/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('staff'),
    (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<StaffMember>('staff', id);
      if (!existing) {
        res.status(404).json({ error: 'Therapist not found.' });
        return;
      }
      const patch = req.body as Partial<StaffMember>;
      const nextPatch: Partial<StaffMember> = { ...patch };
      if (patch.name !== undefined) {
        const trimmedName = patch.name.trim();
        if (!trimmedName) {
          res.status(400).json({ error: 'Therapist full name cannot be empty.' });
          return;
        }
        nextPatch.name = trimmedName;
      }
      if (patch.role !== undefined) {
        nextPatch.role = patch.role.trim() || existing.role;
      }
      if (patch.specialty !== undefined) {
        nextPatch.specialty = patch.specialty.trim();
      }
      if (patch.bio !== undefined) {
        nextPatch.bio = patch.bio.trim();
      }
      if (patch.avatarUrl !== undefined) {
        nextPatch.avatarUrl = patch.avatarUrl.trim();
      }

      const rooms = getCollection<SpaRoom>('rooms');
      if (patch.assignedRoomId !== undefined) {
        if (patch.assignedRoomId === '') {
          nextPatch.assignedRoomId = '';
          nextPatch.assignedRoom = 'Unassigned';
        } else {
          const room = rooms.find((r) => r.id === patch.assignedRoomId);
          if (room) {
            nextPatch.assignedRoomId = room.id;
            nextPatch.assignedRoom = room.name;
          }
        }
      } else if (patch.assignedRoom !== undefined) {
        const room = rooms.find((r) => r.name.toLowerCase() === patch.assignedRoom!.trim().toLowerCase());
        if (room) {
          nextPatch.assignedRoomId = room.id;
          nextPatch.assignedRoom = room.name;
        }
      }

      const updated: StaffMember = { ...existing, ...nextPatch };
      saveRecord('staff', id, updated as unknown as Record<string, unknown>);

      if (updated.name !== existing.name) {
        const allAppointments = getCollection<Appointment>('appointments');
        for (const apt of allAppointments) {
          if (apt.staffId === id) {
            saveRecord('appointments', apt.id, {
              ...apt,
              staffName: updated.name,
            });
          }
        }
      }

      res.json({ staff: updated });
    },
  );

  // Memberships & Clients
  app.post(
    '/api/membership-tiers',
    requireAuth,
    requireAnyPermission('memberships'),
    (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const input = req.body as Omit<MembershipTier, 'id' | 'ownerId' | 'memberUids' | 'active'>;
      const id = makeId('tier');
      const now = new Date().toISOString();
      const tier: MembershipTier = {
        id,
        ownerId: user.uid,
        memberUids: [user.uid],
        ...input,
        active: true,
        createdAt: now,
        updatedAt: now,
      };
      saveRecord('membershipTiers', id, tier as unknown as Record<string, unknown>);
      res.status(201).json({ tier });
    },
  );

  app.patch(
    '/api/membership-tiers/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('memberships'),
    (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<MembershipTier>('membershipTiers', id);
      if (!existing) {
        res.status(404).json({ error: 'Membership tier not found.' });
        return;
      }
      const patch = req.body as Partial<MembershipTier>;
      if (patch.name !== undefined && !patch.name.trim()) {
        res.status(400).json({ error: 'Plan tier name cannot be empty.' });
        return;
      }
      const updated: MembershipTier = {
        ...existing,
        ...patch,
        name: patch.name !== undefined ? patch.name.trim() : existing.name,
        targetAudience:
          patch.targetAudience !== undefined ? patch.targetAudience.trim() : existing.targetAudience,
        perksSummary:
          patch.perksSummary !== undefined ? patch.perksSummary.trim() : existing.perksSummary,
      };
      saveRecord('membershipTiers', id, updated as unknown as Record<string, unknown>);

      if (updated.name !== existing.name) {
        const allClients = getCollection<StoredClient>('clients');
        for (const client of allClients) {
          if (client.membershipTierId === id) {
            saveRecord('clients', client.id, {
              ...client,
              membershipTierName: updated.name,
            });
          }
        }
      }

      res.json({ tier: updated });
    },
  );

  app.delete(
    '/api/membership-tiers/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('memberships'),
    (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<MembershipTier>('membershipTiers', id);
      if (!existing) {
        res.status(404).json({ error: 'Membership tier not found.' });
        return;
      }
      deleteRecord('membershipTiers', id);

      // Preserve existing client credits (no expiration) while detaching deleted tier reference
      const allClients = getCollection<StoredClient>('clients');
      for (const client of allClients) {
        if (client.membershipTierId === id) {
          saveRecord('clients', client.id, {
            ...client,
            membershipTierId: '',
            membershipTierName: 'No Membership',
            membershipStatus: 'none',
            nextRenewalDate: '',
          });
        }
      }

      res.json({ ok: true });
    },
  );

  app.post(
    '/api/clients',
    requireAuth,
    requireAnyPermission('memberships', 'appointments', 'booking_portal'),
    (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const input = req.body as {
        fullName: string;
        email: string;
        phone: string;
        notes: string;
        preferredTherapistId: string;
        membershipTierId: string;
        smsOptIn: boolean;
        emailOptIn: boolean;
        password?: string;
      };
      if (input.password && input.password.length > 0 && input.password.length < 6) {
        res.status(400).json({ error: 'Client portal password must be at least 6 characters.' });
        return;
      }
      const normalizedEmail = (input.email ?? '').trim().toLowerCase();
      if (normalizedEmail) {
        const existingClients = getCollection<StoredClient>('clients');
        if (existingClients.some((c) => c.email.trim().toLowerCase() === normalizedEmail)) {
          res.status(409).json({ error: `A client profile with email "${normalizedEmail}" already exists.` });
          return;
        }
      }
      const tier = input.membershipTierId
        ? getRecord<MembershipTier>('membershipTiers', input.membershipTierId)
        : null;
      const id = makeId('cli');
      const now = new Date().toISOString();
      const client: StoredClient = {
        id,
        ownerId: user.uid,
        memberUids: [user.uid],
        fullName: input.fullName.trim(),
        email: input.email.trim(),
        phone: input.phone.trim(),
        notes: input.notes.trim(),
        preferredTherapistId: input.preferredTherapistId,
        membershipTierId: tier ? tier.id : '',
        membershipTierName: tier ? tier.name : 'No Membership',
        membershipStatus: tier ? 'active' : 'none',
        creditsRemaining: tier ? tier.creditsPerMonth : 0,
        nextRenewalDate: tier ? formatLocalDate(30) : '',
        totalVisits: 0,
        lifetimeSpend: 0,
        smsOptIn: input.smsOptIn,
        emailOptIn: input.emailOptIn,
        ...(input.password && input.password.length >= 6
          ? { passwordHash: hashPassword(input.password) }
          : {}),
        createdAt: now,
        updatedAt: now,
      };
      saveRecord('clients', id, client as unknown as Record<string, unknown>);
      res.status(201).json({ clientId: id });
    },
  );

  app.patch(
    '/api/clients/:id/membership',
    requireAuth,
    requireAdmin,
    requireAnyPermission('memberships'),
    async (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const id = String(req.params.id);
      const client = getRecord<StoredClient>('clients', id);
      if (!client) {
        res.status(404).json({ error: 'Client not found.' });
        return;
      }

      const body = req.body as {
        action: 'assign' | 'status' | 'credits' | 'renew' | 'password' | 'deduct';
        tierId?: string;
        status?: MembershipStatus;
        delta?: number;
        exactCredits?: number;
        password?: string;
        email?: string;
        nextRenewalDate?: string;
        creditsToDeduct?: number;
        category?: 'Massage' | 'Order Item' | 'Service';
        description?: string;
        date?: string;
      };

      if (body.action === 'assign') {
        const tier = body.tierId ? getRecord<MembershipTier>('membershipTiers', body.tierId) : null;
        if (!tier) {
          saveRecord('clients', id, {
            ...client,
            membershipTierId: '',
            membershipTierName: 'No Membership',
            membershipStatus: 'none',
            nextRenewalDate: '',
          });
        } else {
          // Credits never expire: keep existing credits and add the new tier's credits when switching plans
          const nextCredits =
            client.membershipTierId === tier.id
              ? client.creditsRemaining
              : client.creditsRemaining + tier.creditsPerMonth;
          saveRecord('clients', id, {
            ...client,
            membershipTierId: tier.id,
            membershipTierName: tier.name,
            membershipStatus: 'active',
            creditsRemaining: nextCredits,
            nextRenewalDate: formatLocalDate(30),
          });
        }
      } else if (body.action === 'status' && body.status) {
        saveRecord('clients', id, { ...client, membershipStatus: body.status });
      } else if (body.action === 'credits') {
        if (typeof body.exactCredits === 'number' && Number.isFinite(body.exactCredits)) {
          saveRecord('clients', id, {
            ...client,
            creditsRemaining: Math.max(0, Math.floor(body.exactCredits)),
          });
        } else if (typeof body.delta === 'number' && Number.isFinite(body.delta)) {
          saveRecord('clients', id, {
            ...client,
            creditsRemaining: Math.max(0, client.creditsRemaining + Math.floor(body.delta)),
          });
        }
      } else if (body.action === 'deduct') {
        const deductAmt = Math.floor(Number(body.creditsToDeduct) || 0);
        const description = (body.description ?? '').trim();
        const category: CreditDeduction['category'] =
          body.category === 'Massage' || body.category === 'Service'
            ? body.category
            : 'Order Item';
        if (!description) {
          res.status(400).json({ error: 'Enter what the deduction is for (e.g. Massage or ordered item).' });
          return;
        }
        if (deductAmt <= 0) {
          res.status(400).json({ error: 'Deduction amount must be at least 1 credit ($1).' });
          return;
        }
        if (deductAmt > client.creditsRemaining) {
          res.status(400).json({
            error: `Cannot deduct ${deductAmt} credits; client only has ${client.creditsRemaining} credits available.`,
          });
          return;
        }
        const nextCredits = client.creditsRemaining - deductAmt;
        saveRecord('clients', id, {
          ...client,
          creditsRemaining: nextCredits,
        });
        const deductionId = makeId('ded');
        const now = new Date().toISOString();
        const deductionRecord: CreditDeduction = {
          id: deductionId,
          ownerId: user.uid,
          memberUids: [user.uid],
          clientId: client.id,
          clientName: client.fullName,
          category,
          description,
          creditsDeducted: deductAmt,
          recordedByEmail: user.email,
          date:
            body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date.trim())
              ? body.date.trim()
              : formatLocalDate(0),
          createdAt: now,
          updatedAt: now,
        };
        saveRecord(
          'creditDeductions',
          deductionId,
          deductionRecord as unknown as Record<string, unknown>,
        );
      } else if (body.action === 'password') {
        const pwd = body.password ?? '';
        if (pwd.length < 6) {
          res.status(400).json({ error: 'Client portal password must be at least 6 characters.' });
          return;
        }
        const nextEmail = body.email !== undefined ? body.email.trim().toLowerCase() : client.email.trim().toLowerCase();
        if (!nextEmail) {
          res.status(400).json({ error: 'An email address is required so the client can sign in.' });
          return;
        }
        if (nextEmail !== client.email.trim().toLowerCase()) {
          const allClients = getCollection<StoredClient>('clients');
          if (allClients.some((c) => c.id !== id && c.email.trim().toLowerCase() === nextEmail)) {
            res.status(409).json({ error: `Another client already uses "${nextEmail}".` });
            return;
          }
        }
        saveRecord('clients', id, {
          ...client,
          email: nextEmail,
          emailOptIn: true,
          passwordHash: hashPassword(pwd),
        });
      } else if (body.action === 'renew') {
        const requestedDate = (body.nextRenewalDate ?? '').trim();
        if (requestedDate && !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
          res.status(400).json({ error: 'Enter a valid next renewal date (YYYY-MM-DD).' });
          return;
        }
        const nextRenewalDate = requestedDate || formatLocalDate(30);
        // Renew updates the next renewal date ONLY; credits do not increase
        saveRecord('clients', id, {
          ...client,
          membershipStatus: 'active',
          nextRenewalDate,
        });

        const rules = getCollection<NotificationRule>('notificationRules');
        const renewRule = rules.find((r) => r.eventKey === 'membership_renewed' && r.enabled);
        if (renewRule) {
          const studioRow = db
            .prepare('SELECT data_json FROM studios WHERE id = ?')
            .get(SHARED_STUDIO_ID) as { data_json: string } | undefined;
          const studioName = studioRow
            ? ((JSON.parse(studioRow.data_json) as Studio).name ?? 'WELL SPA')
            : 'WELL SPA';
          const vars = {
            clientName: client.fullName,
            tierName: client.membershipTierName || 'Membership',
            creditsRemaining: String(client.creditsRemaining),
            nextRenewalDate,
            studioName,
          };
          const channels = resolveNotificationChannels(
            renewRule.channel,
            client.email,
            client.phone,
            client.emailOptIn,
            client.smsOptIn,
          );
          const now = new Date().toISOString();
          let sentInBatch = 0;
          for (const channel of channels) {
            const logId = makeId('log');
            const recipientContact =
              channel === 'SMS' ? client.phone || client.email : client.email || client.phone;
            const subject = renderNotificationTemplate(renewRule.subjectTemplate, vars);
            const messageBody = renderNotificationTemplate(renewRule.bodyTemplate, vars);
            let status: NotificationLog['status'] = 'sent';
            let sentAtLabel = nowTimeLabel();
            if (channel === 'Email' && recipientContact.includes('@')) {
              try {
                const smtpResult = await sendViaGmailSmtp({
                  to: recipientContact,
                  subject,
                  text: messageBody,
                });
                if (smtpResult.delivered) {
                  sentAtLabel = `${nowTimeLabel()} · SMTP`;
                }
              } catch {
                status = 'failed';
                sentAtLabel = 'SMTP Failed';
              }
            }
            if (status === 'sent') sentInBatch += 1;
            const logEntry: NotificationLog = {
              id: logId,
              ownerId: user.uid,
              memberUids: [user.uid],
              ruleId: renewRule.id,
              eventKey: 'membership_renewed',
              appointmentId: '',
              clientId: client.id,
              clientName: client.fullName,
              recipientContact,
              channel,
              subject,
              messageBody,
              status,
              scheduledFor: `Next Renewal: ${nextRenewalDate}`,
              sentAtLabel,
              createdAt: now,
              updatedAt: now,
            };
            saveRecord('notificationLogs', logId, logEntry as unknown as Record<string, unknown>);
          }
          if (sentInBatch > 0) {
            saveRecord('notificationRules', renewRule.id, {
              ...renewRule,
              sentCount: renewRule.sentCount + sentInBatch,
            });
          }
        }
      }

      res.json({ ok: true });
    },
  );

  // Notifications & Gmail SMTP (smtp.gmail.com)
  app.get(
    '/api/notifications/smtp',
    requireAuth,
    requireAnyPermission('notifications'),
    (_req: AuthedRequest, res: Response) => {
      res.json(getSafeSmtpStatus());
    },
  );

  app.put(
    '/api/notifications/smtp',
    requireAuth,
    requireAdmin,
    requireAnyPermission('notifications'),
    async (req: AuthedRequest, res: Response) => {
      const body = req.body as {
        enabled?: boolean;
        host?: string;
        port?: number;
        smtpUser?: string;
        smtpAppPassword?: string;
        fromName?: string;
        verify?: boolean;
      };
      const existing = getSmtpSettings().settings;
      const host = normalizeSmtpHost(body.host ?? existing.host);
      const smtpUser = (body.smtpUser ?? existing.smtpUser).trim();
      const rawPassword =
        typeof body.smtpAppPassword === 'string' && body.smtpAppPassword.trim()
          ? body.smtpAppPassword.replace(/\s+/g, '')
          : existing.smtpAppPassword;
      const fromName = (body.fromName ?? existing.fromName ?? 'WELL SPA').trim() || 'WELL SPA';
      const port = normalizeSmtpPort(body.port ?? existing.port);
      const enabled = typeof body.enabled === 'boolean' ? body.enabled : existing.enabled;

      if (!smtpUser || !smtpUser.includes('@')) {
        res.status(400).json({ error: 'Enter a valid SMTP sender address.' });
        return;
      }
      if (!rawPassword) {
        res.status(400).json({ error: `Enter your SMTP password for ${host}.` });
        return;
      }

      const candidate: SmtpSettingsStored = {
        enabled,
        host,
        port,
        smtpUser,
        smtpAppPassword: rawPassword,
        fromName,
        lastVerifiedAt: existing.lastVerifiedAt,
        lastError: null,
        fromEnv: false,
      };

      if (body.verify !== false) {
        try {
          const transporter = createSmtpTransporter(candidate);
          await transporter.verify();
          candidate.lastVerifiedAt = new Date().toISOString();
          candidate.lastError = null;
        } catch (err) {
          const message = formatSmtpError(err, candidate.host);
          saveSmtpSettings({
            ...candidate,
            lastVerifiedAt: null,
            lastError: message,
          });
          res.status(400).json({ error: message, smtp: getSafeSmtpStatus() });
          return;
        }
      }

      saveSmtpSettings(candidate);
      res.json({ ok: true, smtp: getSafeSmtpStatus() });
    },
  );

  app.post(
    '/api/notifications/smtp/test',
    requireAuth,
    requireAdmin,
    requireAnyPermission('notifications'),
    async (req: AuthedRequest, res: Response) => {
      const { settings } = getSmtpSettings();
      if (!settings.smtpUser || !settings.smtpAppPassword) {
        res.status(400).json({
          error: 'Configure your Gmail address and App Password for smtp.gmail.com first.',
        });
        return;
      }
      const body = req.body as { to?: string };
      const recipient = (body.to ?? settings.smtpUser).trim();
      if (!recipient.includes('@')) {
        res.status(400).json({ error: 'Enter a valid test recipient email address.' });
        return;
      }

      const previousEnabled = settings.enabled;
      if (!previousEnabled) {
        saveSmtpSettings({ ...settings, enabled: true });
      }
      try {
        const result = await sendViaGmailSmtp({
          to: recipient,
          subject: 'WELL SPA · SMTP Test Notification',
          text: `This test notification confirms that ${settings.fromName} is connected to ${settings.host}:${settings.port} using ${settings.smtpUser}.`,
        });
        if (!previousEnabled) {
          const latest = getSmtpSettings().settings;
          saveSmtpSettings({ ...latest, enabled: false });
        }
        res.json({ ok: true, messageId: result.messageId ?? null, smtp: getSafeSmtpStatus() });
      } catch (err) {
        if (!previousEnabled) {
          const latest = getSmtpSettings().settings;
          saveSmtpSettings({ ...latest, enabled: false });
        }
        res.status(502).json({
          error: err instanceof Error ? err.message : 'SMTP test email failed.',
          smtp: getSafeSmtpStatus(),
        });
      }
    },
  );

  app.delete(
    '/api/notifications/smtp',
    requireAuth,
    requireAdmin,
    requireAnyPermission('notifications'),
    (_req: AuthedRequest, res: Response) => {
      clearSmtpSettings();
      res.json({ ok: true, smtp: getSafeSmtpStatus() });
    },
  );

  app.patch(
    '/api/notification-rules/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('notifications'),
    (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<NotificationRule>('notificationRules', id);
      if (!existing) {
        res.status(404).json({ error: 'Notification rule not found.' });
        return;
      }
      saveRecord('notificationRules', id, {
        ...existing,
        ...(req.body as Partial<NotificationRule>),
      });
      res.json({ ok: true });
    },
  );

  app.post(
    '/api/notifications/dispatch/:id',
    requireAuth,
    requireAnyPermission('notifications'),
    async (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<NotificationLog>('notificationLogs', id);
      if (!existing) {
        res.status(404).json({ error: 'Notification log not found.' });
        return;
      }
      if (existing.status === 'sent') {
        res.json({ ok: true, smtpDelivered: false });
        return;
      }

      let smtpDelivered = false;
      if (existing.channel === 'Email' && existing.recipientContact.includes('@')) {
        try {
          const smtpResult = await sendViaGmailSmtp({
            to: existing.recipientContact,
            subject: existing.subject,
            text: existing.messageBody,
          });
          smtpDelivered = smtpResult.delivered;
        } catch (err) {
          saveRecord('notificationLogs', id, {
            ...existing,
            status: 'failed',
            sentAtLabel: 'SMTP Failed',
          });
          res.status(502).json({
            error: err instanceof Error ? err.message : 'Unable to deliver email via smtp.gmail.com.',
          });
          return;
        }
      }

      saveRecord('notificationLogs', id, {
        ...existing,
        status: 'sent',
        sentAtLabel: smtpDelivered ? `${nowTimeLabel()} · SMTP` : nowTimeLabel(),
      });
      if (existing.ruleId) {
        const rule = getRecord<NotificationRule>('notificationRules', existing.ruleId);
        if (rule) {
          saveRecord('notificationRules', rule.id, { ...rule, sentCount: rule.sentCount + 1 });
        }
      }
      res.json({ ok: true, smtpDelivered });
    },
  );

  app.post(
    '/api/notifications/dispatch-all',
    requireAuth,
    requireAnyPermission('notifications'),
    async (_req: AuthedRequest, res: Response) => {
      const logs = getCollection<NotificationLog>('notificationLogs');
      const pending = logs.filter((l) => l.status === 'scheduled');
      const ruleIncrement = new Map<string, number>();
      let sentCount = 0;
      let failedCount = 0;
      let smtpSentCount = 0;

      for (const item of pending) {
        let smtpDelivered = false;
        let failed = false;
        if (item.channel === 'Email' && item.recipientContact.includes('@')) {
          try {
            const smtpResult = await sendViaGmailSmtp({
              to: item.recipientContact,
              subject: item.subject,
              text: item.messageBody,
            });
            smtpDelivered = smtpResult.delivered;
            if (smtpDelivered) smtpSentCount += 1;
          } catch {
            failed = true;
          }
        }

        if (failed) {
          failedCount += 1;
          saveRecord('notificationLogs', item.id, {
            ...item,
            status: 'failed',
            sentAtLabel: 'SMTP Failed',
          });
        } else {
          sentCount += 1;
          saveRecord('notificationLogs', item.id, {
            ...item,
            status: 'sent',
            sentAtLabel: smtpDelivered ? `${nowTimeLabel()} · SMTP` : nowTimeLabel(),
          });
          if (item.ruleId) {
            ruleIncrement.set(item.ruleId, (ruleIncrement.get(item.ruleId) ?? 0) + 1);
          }
        }
      }
      for (const [ruleId, inc] of ruleIncrement.entries()) {
        const rule = getRecord<NotificationRule>('notificationRules', ruleId);
        if (rule) {
          saveRecord('notificationRules', rule.id, { ...rule, sentCount: rule.sentCount + inc });
        }
      }
      res.json({ count: sentCount, failedCount, smtpSentCount });
    },
  );

  app.post(
    '/api/notifications/manual',
    requireAuth,
    requireAnyPermission('notifications', 'appointments'),
    async (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const body = req.body as {
        clientId: string;
        channel: NotificationChannel;
        subject: string;
        messageBody: string;
        appointmentId?: string;
      };
      const client = getRecord<Client>('clients', body.clientId);
      if (!client) {
        res.status(404).json({ error: 'Client not found.' });
        return;
      }
      const recipientContact =
        body.channel === 'SMS' ? client.phone || client.email : client.email || client.phone;
      const subject = body.subject.trim();
      const messageBody = body.messageBody.trim();

      let smtpDelivered = false;
      if (body.channel === 'Email' && recipientContact.includes('@')) {
        try {
          const smtpResult = await sendViaGmailSmtp({
            to: recipientContact,
            subject,
            text: messageBody,
          });
          smtpDelivered = smtpResult.delivered;
        } catch (err) {
          const failId = makeId('log');
          const failEntry: NotificationLog = {
            id: failId,
            ownerId: user.uid,
            memberUids: [user.uid],
            ruleId: 'manual_dispatch',
            eventKey: 'manual_alert',
            appointmentId: body.appointmentId ?? '',
            clientId: client.id,
            clientName: client.fullName,
            recipientContact,
            channel: body.channel,
            subject,
            messageBody,
            status: 'failed',
            scheduledFor: 'Manual Dispatch',
            sentAtLabel: 'SMTP Failed',
          };
          saveRecord('notificationLogs', failId, failEntry as unknown as Record<string, unknown>);
          res.status(502).json({
            error: err instanceof Error ? err.message : 'Unable to send email via smtp.gmail.com.',
          });
          return;
        }
      }

      const logId = makeId('log');
      const entry: NotificationLog = {
        id: logId,
        ownerId: user.uid,
        memberUids: [user.uid],
        ruleId: 'manual_dispatch',
        eventKey: 'manual_alert',
        appointmentId: body.appointmentId ?? '',
        clientId: client.id,
        clientName: client.fullName,
        recipientContact,
        channel: body.channel,
        subject,
        messageBody,
        status: 'sent',
        scheduledFor: 'Manual Dispatch',
        sentAtLabel: smtpDelivered ? `${nowTimeLabel()} · SMTP` : nowTimeLabel(),
      };
      saveRecord('notificationLogs', logId, entry as unknown as Record<string, unknown>);
      res.status(201).json({ ok: true, smtpDelivered });
    },
  );

  // Services
  app.post(
    '/api/services',
    requireAuth,
    requireAnyPermission('services'),
    (req: AuthedRequest, res: Response) => {
      const user = req.sessionUser!;
      const input = req.body as Omit<SpaService, 'id' | 'ownerId' | 'memberUids' | 'active'>;
      const id = makeId('svc');
      const service: SpaService = {
        id,
        ownerId: user.uid,
        memberUids: [user.uid],
        ...input,
        active: true,
      };
      saveRecord('services', id, service as unknown as Record<string, unknown>);
      res.status(201).json({ service });
    },
  );

  app.patch(
    '/api/services/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('services'),
    (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<SpaService>('services', id);
      if (!existing) {
        res.status(404).json({ error: 'Service not found.' });
        return;
      }
      const patch = req.body as Partial<SpaService>;
      if (patch.name !== undefined && !patch.name.trim()) {
        res.status(400).json({ error: 'Service name cannot be empty.' });
        return;
      }
      const updated: SpaService = {
        ...existing,
        ...patch,
        name: patch.name !== undefined ? patch.name.trim() : existing.name,
        roomType: patch.roomType !== undefined ? patch.roomType.trim() : existing.roomType,
        description: patch.description !== undefined ? patch.description.trim() : existing.description,
      };
      saveRecord('services', id, updated as unknown as Record<string, unknown>);
      res.json({ service: updated });
    },
  );

  app.delete(
    '/api/services/:id',
    requireAuth,
    requireAdmin,
    requireAnyPermission('services'),
    (req: AuthedRequest, res: Response) => {
      const id = String(req.params.id);
      const existing = getRecord<SpaService>('services', id);
      if (!existing) {
        res.status(404).json({ error: 'Service not found.' });
        return;
      }
      deleteRecord('services', id);
      res.json({ ok: true });
    },
  );

  // Public & Client Account Portal Routes (client accounts only; strictly scoped to own records)
  function resolveStudioOwnerUid(): string {
    const primary = db
      .prepare('SELECT id FROM app_users WHERE is_primary = 1 LIMIT 1')
      .get() as { id: string } | undefined;
    return primary?.id ?? 'primary_admin';
  }

  function buildClientPortalPayload(client: StoredClient) {
    const appointments = getCollection<Appointment>('appointments')
      .filter((a) => a.clientId === client.id)
      .sort((a, b) => `${a.date} ${a.startTime}`.localeCompare(`${b.date} ${b.startTime}`));
    const notificationLogs = getCollection<NotificationLog>('notificationLogs')
      .filter((l) => l.clientId === client.id)
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));

    return {
      client: sanitizeClientProfile(client),
      appointments,
      notificationLogs,
    };
  }

  app.get('/api/client/session', (req: Request, res: Response) => {
    const resolved = resolveClientSessionFromRequest(req);
    if (!resolved) {
      res.json({ client: null, sessionExpiresAt: null, appointments: [], notificationLogs: [] });
      return;
    }
    res.json({
      sessionExpiresAt: resolved.expiresAt,
      ...buildClientPortalPayload(resolved.client),
    });
  });

  app.post('/api/client/signup', (req: Request, res: Response) => {
    const body = req.body as {
      fullName?: string;
      email?: string;
      phone?: string;
      password?: string;
    };
    const fullName = (body.fullName ?? '').trim();
    const email = (body.email ?? '').trim().toLowerCase();
    const phone = (body.phone ?? '').trim();
    const password = body.password ?? '';

    if (!fullName || !email || !phone) {
      res.status(400).json({
        error: 'Full Name, Email Address, and Phone Number are required to sign up.',
      });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({
        error: 'Password must be at least 6 characters.',
      });
      return;
    }

    const staffCollision = db
      .prepare('SELECT id FROM app_users WHERE lower(email) = ?')
      .get(email) as { id: string } | undefined;
    if (staffCollision) {
      res.status(409).json({
        error: 'This email is already registered as a studio account. Please sign in on the Sign In screen.',
      });
      return;
    }

    const allClients = getCollection<StoredClient>('clients');
    const duplicateEmail = allClients.find((c) => c.email.trim().toLowerCase() === email);
    if (duplicateEmail) {
      res.status(409).json({
        error: 'An account with this email already exists. Please use Sign In to access your bookings.',
      });
      return;
    }

    const ownerUid = resolveStudioOwnerUid();
    ensureProductionStudioInitialized(ownerUid);
    const clientId = makeId('cli');
    const now = new Date().toISOString();
    const pwdHash = hashPassword(password);
    const newClient: StoredClient = {
      id: clientId,
      ownerId: ownerUid,
      memberUids: [ownerUid],
      fullName,
      email,
      phone,
      notes: 'Signed up via Client Booking Portal.',
      preferredTherapistId: '',
      membershipTierId: '',
      membershipTierName: 'No Membership',
      membershipStatus: 'none',
      creditsRemaining: 0,
      nextRenewalDate: '',
      totalVisits: 0,
      lifetimeSpend: 0,
      smsOptIn: true,
      emailOptIn: true,
      passwordHash: pwdHash,
      createdAt: now,
      updatedAt: now,
    };

    saveRecord('clients', clientId, newClient as unknown as Record<string, unknown>);

    const { token: clientToken, expiresAt } = signClientSessionToken(clientId, passwordTag(pwdHash));
    clearSessionCookie(req, res, 'wellspa_session');
    setSessionCookie(req, res, 'wellspa_client_session', clientToken);
    res.status(201).json({
      clientToken,
      sessionExpiresAt: expiresAt,
      ...buildClientPortalPayload(newClient),
    });
  });

  app.post('/api/client/login', (req: Request, res: Response) => {
    const body = req.body as { email?: string; password?: string };
    const email = (body.email ?? '').trim().toLowerCase();
    const password = body.password ?? '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const ip = getClientIp(req);
    const retryAfterSec = checkLoginRateLimit(ip, email);
    if (retryAfterSec > 0) {
      const waitMins = Math.max(1, Math.ceil(retryAfterSec / 60));
      res.status(429).json({
        error: `Too many failed sign-in attempts. Please wait ${waitMins} minute${waitMins === 1 ? '' : 's'} before trying again.`,
      });
      return;
    }

    const allClients = getCollection<StoredClient>('clients');
    const client = allClients.find(
      (c) =>
        c.email.trim().toLowerCase() === email &&
        typeof c.passwordHash === 'string' &&
        c.passwordHash.length > 0,
    );

    if (!client || !client.passwordHash) {
      verifyPassword(password, DUMMY_PASSWORD_HASH);
      recordLoginFailure(ip, email);
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    if (!verifyPassword(password, client.passwordHash)) {
      recordLoginFailure(ip, email);
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    clearLoginFailures(ip, email);
    const { token: clientToken, expiresAt } = signClientSessionToken(
      client.id,
      passwordTag(client.passwordHash),
    );
    clearSessionCookie(req, res, 'wellspa_session');
    setSessionCookie(req, res, 'wellspa_client_session', clientToken);
    res.json({
      clientToken,
      sessionExpiresAt: expiresAt,
      ...buildClientPortalPayload(client),
    });
  });

  app.post('/api/client/logout', (req: Request, res: Response) => {
    const token = extractClientToken(req);
    if (token) {
      const payload = verifyClientSessionToken(token);
      revokeSessionToken(token, payload?.exp);
    }
    clearSessionCookie(req, res, 'wellspa_client_session');
    res.json({ ok: true });
  });

  app.get('/api/client/portal-data', requireClientAuth, (req: AuthedRequest, res: Response) => {
    res.json(buildClientPortalPayload(req.clientRecord!));
  });

  app.patch(
    '/api/client/appointments/:id/cancel',
    requireClientAuth,
    (req: AuthedRequest, res: Response) => {
      const client = req.clientRecord!;
      const aptId = String(req.params.id);
      const existing = getRecord<Appointment>('appointments', aptId);
      if (!existing) {
        res.status(404).json({ error: 'Booking not found.' });
        return;
      }
      if (existing.clientId !== client.id) {
        res.status(403).json({ error: 'You can only cancel your own bookings.' });
        return;
      }
      if (existing.status !== 'confirmed') {
        res.status(400).json({ error: 'Only confirmed upcoming bookings can be cancelled.' });
        return;
      }

      saveRecord('appointments', aptId, { ...existing, status: 'cancelled' });
      const refundCredits =
        typeof existing.creditsUsed === 'number'
          ? existing.creditsUsed
          : existing.usedMembershipCredit
            ? 1
            : 0;
      if (refundCredits > 0) {
        const freshClient = getRecord<StoredClient>('clients', client.id);
        if (freshClient) {
          saveRecord('clients', client.id, {
            ...freshClient,
            creditsRemaining: freshClient.creditsRemaining + refundCredits,
          });
        }
      }

      const updatedClient = getRecord<StoredClient>('clients', client.id) ?? client;
      res.json(buildClientPortalPayload(updatedClient));
    },
  );

  app.get('/api/public/booking-catalog', (_req: Request, res: Response) => {
    const studioRow = db.prepare('SELECT data_json FROM studios WHERE id = ?').get(SHARED_STUDIO_ID) as
      | { data_json: string }
      | undefined;
    const studioData = studioRow ? (JSON.parse(studioRow.data_json) as Studio) : null;

    const services = getCollection<SpaService>('services')
      .filter((s) => s.active)
      .sort((a, b) => a.name.localeCompare(b.name));
    const staff = getCollection<StaffMember>('staff')
      .filter((s) => s.onDuty)
      .sort((a, b) => a.name.localeCompare(b.name));
    const rooms = getCollection<SpaRoom>('rooms')
      .filter((r) => r.active)
      .sort((a, b) => a.name.localeCompare(b.name));
    const bookedSlots = getCollection<Appointment>('appointments')
      .filter((a) => a.status !== 'cancelled' && a.status !== 'no_show')
      .map((a) => ({
        id: a.id,
        staffId: a.staffId,
        date: a.date,
        startTime: a.startTime,
        durationMinutes: a.durationMinutes,
        status: a.status,
      }));

    res.json({
      studio: studioData
        ? {
            name: studioData.name || VENUE_DEFAULTS.name,
            venueName: studioData.venueName || VENUE_DEFAULTS.venueName,
            tagline: studioData.tagline || VENUE_DEFAULTS.tagline,
            address: studioData.address || VENUE_DEFAULTS.address,
            phone: studioData.phone || VENUE_DEFAULTS.phone,
            contactEmail: studioData.contactEmail || VENUE_DEFAULTS.contactEmail,
            telegramContacts: studioData.telegramContacts || VENUE_DEFAULTS.telegramContacts,
            telegramChannel: studioData.telegramChannel || VENUE_DEFAULTS.telegramChannel,
          }
        : {
            name: VENUE_DEFAULTS.name,
            venueName: VENUE_DEFAULTS.venueName,
            tagline: VENUE_DEFAULTS.tagline,
            address: VENUE_DEFAULTS.address,
            phone: VENUE_DEFAULTS.phone,
            contactEmail: VENUE_DEFAULTS.contactEmail,
            telegramContacts: VENUE_DEFAULTS.telegramContacts,
            telegramChannel: VENUE_DEFAULTS.telegramChannel,
          },
      services,
      staff,
      rooms,
      bookedSlots,
    });
  });

  app.get('/api/public/maps-config', (_req: Request, res: Response) => {
    const apiKey =
      process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '';
    res.json({ apiKey });
  });

  app.post('/api/public/venue-place', async (req: Request, res: Response) => {
    const apiKey =
      process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '';
    if (!apiKey) {
      res.status(503).json({ error: 'Google Maps API key is not configured on the server.' });
      return;
    }
    const { textQuery } = req.body as { textQuery?: string };
    const query = (
      textQuery?.trim() || `${VENUE_DEFAULTS.venueName}, ${VENUE_DEFAULTS.address}`
    ).slice(0, 240);

    try {
      const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask':
            'places.id,places.displayName,places.formattedAddress,places.location,places.googleMapsUri,places.googleMapsLinks',
          'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
        },
        body: JSON.stringify({
          textQuery: query,
          regionCode: 'KH',
          languageCode: 'en',
          pageSize: 1,
        }),
      });
      const payload = (await response.json()) as {
        places?: Array<{
          id?: string;
          displayName?: { text?: string };
          formattedAddress?: string;
          location?: { latitude?: number; longitude?: number };
          googleMapsUri?: string;
          googleMapsLinks?: { directionsUri?: string; placeUri?: string };
        }>;
        error?: { status?: string; message?: string };
      };
      if (
        response.status === 429 ||
        payload?.error?.status === 'RESOURCE_EXHAUSTED'
      ) {
        res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
        return;
      }
      if (!response.ok) {
        res.status(response.status).json({
          error: payload?.error?.message || 'Unable to resolve venue location.',
        });
        return;
      }
      const firstPlace = payload?.places?.[0] ?? null;
      res.json({ place: firstPlace });
    } catch {
      res.status(502).json({ error: 'Failed to contact Google Places service.' });
    }
  });

  app.post('/api/public/appointments', async (req: Request, res: Response) => {
    const input = req.body as {
      clientName?: string;
      clientEmail?: string;
      clientPhone?: string;
      clientPassword?: string;
      serviceId?: string;
      staffId?: string;
      roomName?: string;
      date?: string;
      startTime?: string;
      useMembershipCredit?: boolean;
      creditsToDeduct?: number;
      notes?: string;
    };

    const ownerUid = resolveStudioOwnerUid();
    const service = input.serviceId ? getRecord<SpaService>('services', input.serviceId) : null;
    const member = input.staffId ? getRecord<StaffMember>('staff', input.staffId) : null;

    if (!service || !member) {
      res.status(400).json({ error: 'Selected treatment or therapist was not found.' });
      return;
    }
    if (!input.date || !input.startTime) {
      res.status(400).json({ error: 'Date and time slot are required.' });
      return;
    }

    if (hasTherapistTimeConflict(member.id, input.date, input.startTime, service.durationMinutes)) {
      res.status(409).json({
        error: 'This time slot was just booked for this therapist. Please choose another available time.',
      });
      return;
    }
    ensureProductionStudioInitialized(ownerUid);

    let clientRecord = resolveClientFromRequest(req);
    let issuedClientToken: string | undefined;

    if (!clientRecord) {
      const clientName = (input.clientName ?? '').trim();
      const clientEmail = (input.clientEmail ?? '').trim().toLowerCase();
      const clientPhone = (input.clientPhone ?? '').trim();
      const clientPassword = input.clientPassword ?? '';

      if (!clientName || !clientEmail || !clientPhone) {
        res.status(400).json({
          error: 'Full Name, Email Address, and Phone Number are required for new client sign up.',
        });
        return;
      }
      if (clientPassword.length < 6) {
        res.status(400).json({
          error: 'Please enter a password of at least 6 characters for your new client account.',
        });
        return;
      }

      const staffCollision = db
        .prepare('SELECT id FROM app_users WHERE lower(email) = ?')
        .get(clientEmail) as { id: string } | undefined;
      if (staffCollision) {
        res.status(409).json({
          error: 'This email is already registered as a studio account. Please sign in on the Sign In screen.',
        });
        return;
      }

      const allClients = getCollection<StoredClient>('clients');
      const existingByEmail = allClients.find(
        (c) => c.email.trim().toLowerCase() === clientEmail,
      );
      if (existingByEmail) {
        res.status(409).json({
          error: 'An account with this email already exists. Please use Sign In to book with your account.',
        });
        return;
      }

      const clientId = makeId('cli');
      const now = new Date().toISOString();
      const pwdHash = hashPassword(clientPassword);
      clientRecord = {
        id: clientId,
        ownerId: ownerUid,
        memberUids: [ownerUid],
        fullName: clientName,
        email: clientEmail,
        phone: clientPhone,
        notes: 'Signed up via Client Booking Portal.',
        preferredTherapistId: member.id,
        membershipTierId: '',
        membershipTierName: 'No Membership',
        membershipStatus: 'none',
        creditsRemaining: 0,
        nextRenewalDate: '',
        totalVisits: 0,
        lifetimeSpend: 0,
        smsOptIn: true,
        emailOptIn: true,
        passwordHash: pwdHash,
        createdAt: now,
        updatedAt: now,
      };
      saveRecord('clients', clientId, clientRecord as unknown as Record<string, unknown>);
      const signed = signClientSessionToken(clientId, passwordTag(pwdHash));
      issuedClientToken = signed.token;
      clearSessionCookie(req, res, 'wellspa_session');
      setSessionCookie(req, res, 'wellspa_client_session', signed.token);
    }

    const deduction = computeCreditDeduction(
      service.price,
      clientRecord.creditsRemaining,
      input.creditsToDeduct,
      input.useMembershipCredit,
    );
    const appointmentId = makeId('apt');
    const now = new Date().toISOString();
    const newAppointment: Appointment = {
      id: appointmentId,
      ownerId: ownerUid,
      memberUids: [ownerUid],
      clientId: clientRecord.id,
      clientName: clientRecord.fullName,
      clientEmail: clientRecord.email,
      clientPhone: clientRecord.phone,
      serviceId: service.id,
      serviceName: service.name,
      staffId: member.id,
      staffName: member.name,
      roomName: input.roomName?.trim() || member.assignedRoom || 'Unassigned',
      date: input.date,
      startTime: input.startTime,
      durationMinutes: service.durationMinutes,
      price: service.price,
      usedMembershipCredit: deduction.usedMembershipCredit,
      creditsUsed: deduction.creditsUsed,
      amountPaid: deduction.amountPaid,
      status: 'confirmed',
      notes: (input.notes ?? '').trim(),
      confirmationSent: true,
      reminderSent: false,
      createdAt: now,
      updatedAt: now,
    };

    saveRecord('appointments', appointmentId, newAppointment as unknown as Record<string, unknown>);

    if (deduction.creditsUsed > 0) {
      const nextCredits = Math.max(0, clientRecord.creditsRemaining - deduction.creditsUsed);
      clientRecord = { ...clientRecord, creditsRemaining: nextCredits };
      saveRecord('clients', clientRecord.id, clientRecord as unknown as Record<string, unknown>);
    }

    const studioRow = db.prepare('SELECT data_json FROM studios WHERE id = ?').get(SHARED_STUDIO_ID) as
      | { data_json: string }
      | undefined;
    const studioName = studioRow
      ? ((JSON.parse(studioRow.data_json) as Studio).name ?? 'WELL SPA')
      : 'WELL SPA';

    await triggerNotificationForEvent({
      ownerId: ownerUid,
      eventKey: 'booking_confirmed',
      appointment: newAppointment,
      studioName,
    });
    await triggerNotificationForEvent({
      ownerId: ownerUid,
      eventKey: 'reminder_24h',
      appointment: newAppointment,
      studioName,
    });

    res.status(201).json({
      appointmentId,
      appointment: newAppointment,
      clientToken: issuedClientToken,
      ...buildClientPortalPayload(clientRecord),
    });
  });

  const httpServer = http.createServer(app);
  let viteServer: {
    middlewares: express.RequestHandler;
    close: () => Promise<void>;
  } | null = null;
  let viteReadyPromise: Promise<void> | null = null;
  let viteInitError: Error | null = null;

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    viteReadyPromise = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            hmr: false,
            ws: false,
            watch: null,
            allowedHosts: true,
          },
          appType: 'spa',
        }),
      )
      .then((vite) => {
        viteServer = vite;
      })
      .catch((err) => {
        viteInitError = err instanceof Error ? err : new Error(String(err));
        console.error('Vite middleware initialization failed:', viteInitError);
      });

    app.use(async (req: Request, res: Response, next: NextFunction) => {
      if (viteReadyPromise && !viteServer && !viteInitError) {
        await viteReadyPromise;
      }
      if (viteInitError) {
        res.status(500).send('Frontend dev middleware failed to initialize.');
        return;
      }
      if (viteServer) {
        viteServer.middlewares(req, res, next);
        return;
      }
      next();
    });
  }

  httpServer.on('error', (err) => {
    console.error('HTTP server error:', err);
    process.exit(1);
  });

  const shutdown = () => {
    httpServer.close(() => {
      if (viteServer) {
        void viteServer.close().finally(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`WELL SPA server listening on http://0.0.0.0:${PORT}`);
    void getBackendDatabaseStatus().then((status) => {
      console.log(
        `[database] mode=independent_sqlite sqlite=${status.sqlite.connected ? 'connected' : 'error'} (users=${status.sqlite.usersCount}, studios=${status.sqlite.studiosCount}, records=${status.sqlite.recordsCount})`,
      );
    });
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
