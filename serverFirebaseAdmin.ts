import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import {
  FieldValue,
  Timestamp as AdminTimestamp,
  getFirestore,
  type Firestore as AdminFirestore,
} from 'firebase-admin/firestore';
import {
  PRIMARY_ADMIN_EMAIL,
  SHARED_STUDIO_ID,
  SIMULATION_RECORD_IDS,
  VENUE_DEFAULTS,
  emailToDocKey,
} from './src/lib/seedStudio.ts';
import type {
  AuthorizedUser,
  AuthorizedUserRole,
  Studio,
  UserPermissions,
} from './src/types/spa.ts';

export type SyncCollectionName =
  | 'rooms'
  | 'services'
  | 'staff'
  | 'membershipTiers'
  | 'clients'
  | 'appointments'
  | 'notificationRules'
  | 'notificationLogs'
  | 'creditDeductions';

export const ALL_SYNC_COLLECTIONS: SyncCollectionName[] = [
  'rooms',
  'services',
  'staff',
  'membershipTiers',
  'clients',
  'appointments',
  'notificationRules',
  'notificationLogs',
  'creditDeductions',
];

const SIMULATION_ID_SET = new Set<string>(Object.values(SIMULATION_RECORD_IDS).flat());

interface AppletFirebaseConfig {
  projectId: string;
  firestoreDatabaseId: string;
  apiKey: string;
}

export interface FirestoreAdminStatus {
  configured: boolean;
  connected: boolean;
  mode: 'admin_sdk';
  projectId: string;
  databaseId: string;
  lastSyncAt: string | null;
  errorCode: string | null;
  error: string | null;
}

function readAppletConfig(): AppletFirebaseConfig {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<AppletFirebaseConfig>;
      return {
        projectId: String(parsed.projectId ?? '').trim(),
        firestoreDatabaseId: String(parsed.firestoreDatabaseId ?? '(default)').trim() || '(default)',
        apiKey: String(parsed.apiKey ?? '').trim(),
      };
    }
  } catch {
    // Ignore missing or unreadable config
  }
  return { projectId: '', firestoreDatabaseId: '(default)', apiKey: '' };
}

function isPlaceholderConfig(cfg: AppletFirebaseConfig): boolean {
  return (
    !cfg.projectId ||
    cfg.projectId === 'remixed-project-id' ||
    cfg.firestoreDatabaseId === 'remixed-firestore-database-id'
  );
}

let cachedAdminApp: App | null = null;
let cachedAdminDb: AdminFirestore | null = null;
let adminConnected = false;
let lastSyncAt: string | null = null;
let lastErrorCode: string | null = null;
let lastErrorMessage: string | null = null;
let activeSyncPromise: Promise<FirestoreAdminStatus> | null = null;

function ensureAdminHandles(): {
  cfg: AppletFirebaseConfig;
  app: App | null;
  firestore: AdminFirestore | null;
} {
  const cfg = readAppletConfig();
  if (isPlaceholderConfig(cfg)) {
    return { cfg, app: null, firestore: null };
  }

  if (!cachedAdminApp) {
    cachedAdminApp = getApps().length
      ? getApp()
      : initializeApp({ projectId: cfg.projectId });
  }

  if (!cachedAdminDb) {
    cachedAdminDb =
      cfg.firestoreDatabaseId && cfg.firestoreDatabaseId !== '(default)'
        ? getFirestore(cachedAdminApp, cfg.firestoreDatabaseId)
        : getFirestore(cachedAdminApp);
  }

  return { cfg, app: cachedAdminApp, firestore: cachedAdminDb };
}

function classifyAdminError(err: unknown): { code: string; message: string } {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown Firestore error');
  const numericCode =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';

  if (
    numericCode === '7' ||
    /PERMISSION_DENIED/i.test(raw) ||
    /Missing or insufficient permissions/i.test(raw) ||
    /caller does not have permission/i.test(raw)
  ) {
    return {
      code: 'PERMISSION_DENIED',
      message:
        'Firestore IAM permission denied (roles/datastore.user required on the Google Cloud project for server API access).',
    };
  }

  if (/Could not load the default credentials/i.test(raw) || /UNAUTHENTICATED/i.test(raw)) {
    return {
      code: 'UNAUTHENTICATED',
      message: 'Application Default Credentials are not available for Firestore API access.',
    };
  }

  if (/NOT_FOUND/i.test(raw) || numericCode === '5') {
    return {
      code: 'NOT_FOUND',
      message: raw,
    };
  }

  return {
    code: numericCode || 'FIRESTORE_ERROR',
    message: raw,
  };
}

function sanitizeId(raw: unknown, fallback = 'well_spa_owner'): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeStr(raw: unknown, maxLen: number, fallback = ''): string {
  const str = typeof raw === 'string' ? raw : raw == null ? fallback : String(raw);
  return str.slice(0, maxLen);
}

function sanitizeNum(raw: unknown, min: number, max: number, fallback = 0): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeMemberUids(raw: unknown, fallbackUid = 'well_spa_api'): string[] {
  const arr = Array.isArray(raw)
    ? raw.map((v) => sanitizeId(v, fallbackUid)).filter(Boolean)
    : [];
  const merged = Array.from(new Set(arr.length > 0 ? arr : [fallbackUid])).slice(0, 25);
  return merged.length > 0 ? merged : [fallbackUid];
}

function sanitizeMemberEmails(raw: unknown, extraEmails?: string[]): string[] {
  const candidates: string[] = [PRIMARY_ADMIN_EMAIL.toLowerCase()];
  if (Array.isArray(extraEmails)) {
    for (const e of extraEmails) {
      const clean = String(e ?? '').trim().toLowerCase();
      if (clean.length >= 3 && clean.length <= 160 && clean.includes('@')) {
        candidates.push(clean);
      }
    }
  }
  if (Array.isArray(raw)) {
    for (const e of raw) {
      const clean = String(e ?? '').trim().toLowerCase();
      if (clean.length >= 3 && clean.length <= 160 && clean.includes('@')) {
        candidates.push(clean);
      }
    }
  }
  return Array.from(new Set(candidates)).slice(0, 25);
}

function convertAdminTimestampToIso(val: unknown): string {
  if (val instanceof AdminTimestamp) {
    return val.toDate().toISOString();
  }
  if (
    val &&
    typeof val === 'object' &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    return val;
  }
  return new Date().toISOString();
}

function toTimestampOrServer(isoOrTs: unknown): unknown {
  if (isoOrTs instanceof AdminTimestamp) return isoOrTs;
  if (typeof isoOrTs === 'string' && isoOrTs.trim()) {
    const ms = Date.parse(isoOrTs);
    if (Number.isFinite(ms)) {
      return AdminTimestamp.fromMillis(ms);
    }
  }
  return FieldValue.serverTimestamp();
}

function buildAdminStudioDoc(studio: Partial<Studio>, memberEmails: string[]): Record<string, unknown> {
  const ownerId = sanitizeId(studio.ownerId, 'well_spa_api');
  return {
    ownerId,
    memberUids: sanitizeMemberUids(studio.memberUids, ownerId),
    memberEmails: sanitizeMemberEmails(studio.memberEmails, memberEmails),
    name: sanitizeStr(studio.name, 120, VENUE_DEFAULTS.name) || VENUE_DEFAULTS.name,
    venueName:
      sanitizeStr(studio.venueName, 160, VENUE_DEFAULTS.venueName) || VENUE_DEFAULTS.venueName,
    tagline: sanitizeStr(studio.tagline, 200, VENUE_DEFAULTS.tagline),
    timezone: sanitizeStr(studio.timezone, 64, VENUE_DEFAULTS.timezone) || VENUE_DEFAULTS.timezone,
    currency: sanitizeStr(studio.currency, 8, VENUE_DEFAULTS.currency) || VENUE_DEFAULTS.currency,
    address: sanitizeStr(studio.address, 240, VENUE_DEFAULTS.address),
    phone: sanitizeStr(studio.phone, 64, VENUE_DEFAULTS.phone),
    contactEmail: sanitizeStr(studio.contactEmail, 160, VENUE_DEFAULTS.contactEmail),
    telegramContacts: sanitizeStr(studio.telegramContacts, 160, VENUE_DEFAULTS.telegramContacts),
    telegramChannel: sanitizeStr(studio.telegramChannel, 160, VENUE_DEFAULTS.telegramChannel),
    seeded: false,
    createdAt: toTimestampOrServer(studio.createdAt),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function buildAdminRecordDoc(
  colName: SyncCollectionName,
  record: Record<string, unknown>,
  memberEmails: string[],
): Record<string, unknown> {
  const ownerId = sanitizeId(record.ownerId, 'well_spa_api');
  const memberUids = sanitizeMemberUids(record.memberUids, ownerId);
  const emails = sanitizeMemberEmails(record.memberEmails, memberEmails);
  const timestamps = {
    createdAt: toTimestampOrServer(record.createdAt),
    updatedAt: FieldValue.serverTimestamp(),
  };

  switch (colName) {
    case 'rooms':
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        name: sanitizeStr(record.name, 120, 'Treatment Suite') || 'Treatment Suite',
        roomType: sanitizeStr(record.roomType, 80, 'Treatment Suite') || 'Treatment Suite',
        active: Boolean(record.active ?? true),
        notes: sanitizeStr(record.notes, 500, ''),
        ...timestamps,
      };
    case 'services': {
      const allowedCategories = ['Massage', 'Facial', 'Body Ritual', 'Hydrotherapy', 'Add-On'];
      const category = allowedCategories.includes(String(record.category))
        ? String(record.category)
        : 'Massage';
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        name: sanitizeStr(record.name, 120, 'Spa Treatment') || 'Spa Treatment',
        category,
        durationMinutes: sanitizeNum(record.durationMinutes, 5, 480, 60),
        bufferMinutes: sanitizeNum(record.bufferMinutes, 0, 60, 15),
        price: sanitizeNum(record.price, 0, 50000, 0),
        roomType: sanitizeStr(record.roomType, 80, 'Standard Suite') || 'Standard Suite',
        description: sanitizeStr(record.description, 500, ''),
        active: Boolean(record.active ?? true),
        ...timestamps,
      };
    }
    case 'staff': {
      const workDays = Array.isArray(record.workDays)
        ? record.workDays.map((d) => sanitizeStr(d, 10)).slice(0, 7)
        : [];
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        name: sanitizeStr(record.name, 120, 'Therapist') || 'Therapist',
        role: sanitizeStr(record.role, 80, 'Therapist') || 'Therapist',
        specialty: sanitizeStr(record.specialty, 160, ''),
        bio: sanitizeStr(record.bio, 400, ''),
        avatarUrl: sanitizeStr(record.avatarUrl, 250000, ''),
        ...(typeof record.assignedRoomId === 'string'
          ? { assignedRoomId: sanitizeStr(record.assignedRoomId, 128, '') }
          : {}),
        assignedRoom: sanitizeStr(record.assignedRoom, 80, 'Unassigned') || 'Unassigned',
        onDuty: Boolean(record.onDuty ?? true),
        workDays,
        shiftStart: sanitizeStr(record.shiftStart, 10, '09:00') || '09:00',
        shiftEnd: sanitizeStr(record.shiftEnd, 10, '18:00') || '18:00',
        breakStart: sanitizeStr(record.breakStart, 10, ''),
        breakEnd: sanitizeStr(record.breakEnd, 10, ''),
        ...timestamps,
      };
    }
    case 'membershipTiers':
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        name: sanitizeStr(record.name, 100, 'Membership Plan') || 'Membership Plan',
        targetAudience: sanitizeStr(record.targetAudience, 120, ''),
        monthlyPrice: sanitizeNum(record.monthlyPrice, 0, 50000, 0),
        creditsPerMonth: sanitizeNum(record.creditsPerMonth, 0, 50000, 0),
        retailDiscountPercent: sanitizeNum(record.retailDiscountPercent, 0, 100, 0),
        priorityWindowHours: sanitizeNum(record.priorityWindowHours, 0, 720, 24),
        perksSummary: sanitizeStr(record.perksSummary, 400, ''),
        active: Boolean(record.active ?? true),
        ...timestamps,
      };
    case 'clients': {
      const allowedMembership = ['none', 'active', 'paused', 'cancelled'];
      const membershipStatus = allowedMembership.includes(String(record.membershipStatus))
        ? String(record.membershipStatus)
        : 'none';
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        fullName: sanitizeStr(record.fullName, 120, 'Client') || 'Client',
        email: sanitizeStr(record.email, 160, ''),
        phone: sanitizeStr(record.phone, 32, ''),
        notes: sanitizeStr(record.notes, 500, ''),
        preferredTherapistId: sanitizeStr(record.preferredTherapistId, 128, ''),
        membershipTierId: sanitizeStr(record.membershipTierId, 128, ''),
        membershipTierName: sanitizeStr(record.membershipTierName, 100, 'No Membership'),
        membershipStatus,
        creditsRemaining: sanitizeNum(record.creditsRemaining, 0, 100000, 0),
        nextRenewalDate: sanitizeStr(record.nextRenewalDate, 20, ''),
        totalVisits: sanitizeNum(record.totalVisits, 0, 100000, 0),
        lifetimeSpend: sanitizeNum(record.lifetimeSpend, 0, 10000000, 0),
        smsOptIn: Boolean(record.smsOptIn ?? true),
        emailOptIn: Boolean(record.emailOptIn ?? true),
        ...timestamps,
      };
    }
    case 'appointments': {
      const allowedStatuses = [
        'confirmed',
        'checked_in',
        'in_progress',
        'completed',
        'cancelled',
        'no_show',
      ];
      const status = allowedStatuses.includes(String(record.status))
        ? String(record.status)
        : 'confirmed';
      const dateStr = sanitizeStr(record.date, 12, '2026-01-01').slice(0, 10);
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        clientId: sanitizeStr(record.clientId, 128, ''),
        clientName: sanitizeStr(record.clientName, 120, 'Guest') || 'Guest',
        clientEmail: sanitizeStr(record.clientEmail, 160, ''),
        clientPhone: sanitizeStr(record.clientPhone, 32, ''),
        serviceId: sanitizeStr(record.serviceId, 128, 'svc') || 'svc',
        serviceName: sanitizeStr(record.serviceName, 120, 'Service') || 'Service',
        staffId: sanitizeStr(record.staffId, 128, 'stf') || 'stf',
        staffName: sanitizeStr(record.staffName, 120, 'Therapist') || 'Therapist',
        roomName: sanitizeStr(record.roomName, 80, 'Unassigned') || 'Unassigned',
        date: dateStr.length === 10 ? dateStr : '2026-01-01',
        startTime: sanitizeStr(record.startTime, 8, '09:00') || '09:00',
        durationMinutes: sanitizeNum(record.durationMinutes, 5, 480, 60),
        price: sanitizeNum(record.price, 0, 50000, 0),
        usedMembershipCredit: Boolean(record.usedMembershipCredit ?? false),
        ...(typeof record.creditsUsed === 'number'
          ? { creditsUsed: sanitizeNum(record.creditsUsed, 0, 50000, 0) }
          : {}),
        ...(typeof record.amountPaid === 'number'
          ? { amountPaid: sanitizeNum(record.amountPaid, 0, 50000, 0) }
          : {}),
        status,
        notes: sanitizeStr(record.notes, 500, ''),
        confirmationSent: Boolean(record.confirmationSent ?? true),
        reminderSent: Boolean(record.reminderSent ?? false),
        ...timestamps,
      };
    }
    case 'notificationRules': {
      const allowedKeys = [
        'booking_confirmed',
        'reminder_24h',
        'checkin_2h',
        'post_visit_rebook',
        'membership_renewed',
      ];
      const eventKey = allowedKeys.includes(String(record.eventKey))
        ? String(record.eventKey)
        : 'booking_confirmed';
      const allowedChannels = ['Email + SMS', 'SMS', 'Email'];
      const channel = allowedChannels.includes(String(record.channel))
        ? String(record.channel)
        : 'Email + SMS';
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        eventKey,
        title: sanitizeStr(record.title, 120, 'Notification Rule') || 'Notification Rule',
        channel,
        timingLabel: sanitizeStr(record.timingLabel, 80, 'Immediate') || 'Immediate',
        enabled: Boolean(record.enabled ?? true),
        subjectTemplate: sanitizeStr(record.subjectTemplate, 200, ''),
        bodyTemplate: sanitizeStr(record.bodyTemplate, 800, ''),
        sentCount: sanitizeNum(record.sentCount, 0, 1000000, 0),
        ...timestamps,
      };
    }
    case 'notificationLogs': {
      const channel = record.channel === 'SMS' ? 'SMS' : 'Email';
      const status =
        record.status === 'scheduled' || record.status === 'failed' ? record.status : 'sent';
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        ruleId: sanitizeStr(record.ruleId, 128, ''),
        eventKey: sanitizeStr(record.eventKey, 64, ''),
        appointmentId: sanitizeStr(record.appointmentId, 128, ''),
        clientId: sanitizeStr(record.clientId, 128, ''),
        clientName: sanitizeStr(record.clientName, 120, 'Client') || 'Client',
        recipientContact: sanitizeStr(record.recipientContact, 160, ''),
        channel,
        subject: sanitizeStr(record.subject, 200, ''),
        messageBody: sanitizeStr(record.messageBody, 900, ''),
        status,
        scheduledFor: sanitizeStr(record.scheduledFor, 80, ''),
        sentAtLabel: sanitizeStr(record.sentAtLabel, 80, ''),
        ...timestamps,
      };
    }
    case 'creditDeductions': {
      const category =
        record.category === 'Massage' || record.category === 'Service'
          ? record.category
          : 'Order Item';
      return {
        ownerId,
        memberUids,
        memberEmails: emails,
        clientId: sanitizeStr(record.clientId, 128, 'cli') || 'cli',
        clientName: sanitizeStr(record.clientName, 120, 'Client') || 'Client',
        category,
        description: sanitizeStr(record.description, 300, 'Deduction') || 'Deduction',
        creditsDeducted: sanitizeNum(record.creditsDeducted, 1, 50000, 1),
        recordedByEmail: sanitizeStr(record.recordedByEmail, 160, ''),
        date: sanitizeStr(record.date, 20, '2026-01-01') || '2026-01-01',
        ...timestamps,
      };
    }
  }
}

function buildPublicSubdocPayload(
  colName: SyncCollectionName,
  record: Record<string, unknown>,
): {
  sub: 'services' | 'rooms' | 'staff' | 'bookedSlots';
  payload: Record<string, unknown> | null;
} | null {
  if (colName === 'services') {
    if (!Boolean(record.active ?? true)) {
      return { sub: 'services', payload: null };
    }
    const allowedCategories = ['Massage', 'Facial', 'Body Ritual', 'Hydrotherapy', 'Add-On'];
    const category = allowedCategories.includes(String(record.category))
      ? String(record.category)
      : 'Massage';
    return {
      sub: 'services',
      payload: {
        name: sanitizeStr(record.name, 120, 'Spa Treatment') || 'Spa Treatment',
        category,
        durationMinutes: sanitizeNum(record.durationMinutes, 5, 480, 60),
        bufferMinutes: sanitizeNum(record.bufferMinutes, 0, 60, 15),
        price: sanitizeNum(record.price, 0, 50000, 0),
        roomType: sanitizeStr(record.roomType, 80, 'Standard Suite') || 'Standard Suite',
        description: sanitizeStr(record.description, 500, ''),
        active: true,
        updatedAt: FieldValue.serverTimestamp(),
      },
    };
  }
  if (colName === 'rooms') {
    if (!Boolean(record.active ?? true)) {
      return { sub: 'rooms', payload: null };
    }
    return {
      sub: 'rooms',
      payload: {
        name: sanitizeStr(record.name, 120, 'Treatment Suite') || 'Treatment Suite',
        roomType: sanitizeStr(record.roomType, 80, 'Treatment Suite') || 'Treatment Suite',
        active: true,
        notes: sanitizeStr(record.notes, 500, ''),
        updatedAt: FieldValue.serverTimestamp(),
      },
    };
  }
  if (colName === 'staff') {
    if (!Boolean(record.onDuty ?? true)) {
      return { sub: 'staff', payload: null };
    }
    const workDays = Array.isArray(record.workDays)
      ? record.workDays.map((d) => sanitizeStr(d, 10)).slice(0, 7)
      : [];
    return {
      sub: 'staff',
      payload: {
        name: sanitizeStr(record.name, 120, 'Therapist') || 'Therapist',
        role: sanitizeStr(record.role, 80, 'Therapist') || 'Therapist',
        specialty: sanitizeStr(record.specialty, 160, ''),
        bio: sanitizeStr(record.bio, 400, ''),
        avatarUrl: sanitizeStr(record.avatarUrl, 250000, ''),
        ...(typeof record.assignedRoomId === 'string'
          ? { assignedRoomId: sanitizeStr(record.assignedRoomId, 128, '') }
          : {}),
        assignedRoom: sanitizeStr(record.assignedRoom, 80, 'Unassigned') || 'Unassigned',
        onDuty: true,
        workDays,
        shiftStart: sanitizeStr(record.shiftStart, 10, '09:00') || '09:00',
        shiftEnd: sanitizeStr(record.shiftEnd, 10, '18:00') || '18:00',
        breakStart: sanitizeStr(record.breakStart, 10, ''),
        breakEnd: sanitizeStr(record.breakEnd, 10, ''),
        updatedAt: FieldValue.serverTimestamp(),
      },
    };
  }
  if (colName === 'appointments') {
    const status = String(record.status ?? 'confirmed');
    if (!['confirmed', 'checked_in', 'in_progress'].includes(status)) {
      return { sub: 'bookedSlots', payload: null };
    }
    const dateStr = sanitizeStr(record.date, 12, '2026-01-01').slice(0, 10);
    return {
      sub: 'bookedSlots',
      payload: {
        staffId: sanitizeStr(record.staffId, 128, 'stf') || 'stf',
        date: dateStr.length === 10 ? dateStr : '2026-01-01',
        startTime: sanitizeStr(record.startTime, 8, '09:00') || '09:00',
        durationMinutes: sanitizeNum(record.durationMinutes, 5, 480, 60),
        status,
        updatedAt: FieldValue.serverTimestamp(),
      },
    };
  }
  return null;
}

function getActiveMemberEmailsFromSqlite(db: DatabaseSync): string[] {
  const rows = db
    .prepare('SELECT email, active FROM app_users')
    .all() as Array<{ email: string; active: number }>;
  return rows
    .filter((r) => r.active === 1 && r.email.includes('@'))
    .map((r) => r.email.trim().toLowerCase());
}

export async function verifyAdminFirebaseIdToken(idToken: string): Promise<{
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string;
}> {
  const { app } = ensureAdminHandles();
  if (!app) {
    throw new Error('Firebase project is not configured.');
  }
  const decoded = await getAuth(app).verifyIdToken(idToken);
  const email = typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : '';
  if (!email || decoded.email_verified !== true) {
    throw new Error('Verified Google email address is required.');
  }
  const name =
    typeof decoded.name === 'string' && decoded.name.trim()
      ? decoded.name.trim()
      : email.split('@')[0];
  return {
    uid: decoded.uid,
    email,
    emailVerified: true,
    name,
  };
}

export function getFirestoreAdminStatus(): FirestoreAdminStatus {
  const cfg = readAppletConfig();
  return {
    configured: !isPlaceholderConfig(cfg),
    connected: adminConnected,
    mode: 'admin_sdk',
    projectId: cfg.projectId,
    databaseId: cfg.firestoreDatabaseId,
    lastSyncAt,
    errorCode: lastErrorCode,
    error: lastErrorMessage,
  };
}

export async function pushRecordToFirestoreAdmin(
  db: DatabaseSync,
  colName: string,
  id: string,
  op: 'upsert' | 'delete',
  record?: Record<string, unknown> | null,
): Promise<boolean> {
  if (!ALL_SYNC_COLLECTIONS.includes(colName as SyncCollectionName)) return false;
  if (SIMULATION_ID_SET.has(id)) return false;

  const { firestore } = ensureAdminHandles();
  if (!firestore) return false;

  const typedCol = colName as SyncCollectionName;
  const docRef = firestore
    .collection('studios')
    .doc(SHARED_STUDIO_ID)
    .collection(typedCol)
    .doc(id);

  try {
    if (op === 'delete') {
      await docRef.delete();
      const pubMapping = buildPublicSubdocPayload(typedCol, {});
      if (pubMapping) {
        await firestore
          .collection('publicCatalog')
          .doc(SHARED_STUDIO_ID)
          .collection(pubMapping.sub)
          .doc(id)
          .delete()
          .catch(() => {});
      }
    } else if (record) {
      const memberEmails = getActiveMemberEmailsFromSqlite(db);
      const payload = buildAdminRecordDoc(typedCol, record, memberEmails);
      await docRef.set(payload, { merge: false });
      const pubMapping = buildPublicSubdocPayload(typedCol, record);
      if (pubMapping) {
        const pubRef = firestore
          .collection('publicCatalog')
          .doc(SHARED_STUDIO_ID)
          .collection(pubMapping.sub)
          .doc(id);
        if (pubMapping.payload) {
          await pubRef.set(pubMapping.payload, { merge: false });
        } else {
          await pubRef.delete().catch(() => {});
        }
      }
    }

    db.prepare('DELETE FROM pending_cloud_ops WHERE collection = ? AND id = ?').run(colName, id);
    adminConnected = true;
    lastErrorCode = null;
    lastErrorMessage = null;
    lastSyncAt = new Date().toISOString();
    return true;
  } catch (err) {
    const info = classifyAdminError(err);
    adminConnected = false;
    lastErrorCode = info.code;
    lastErrorMessage = info.message;
    return false;
  }
}

export async function pushStaffAccessToFirestoreAdmin(
  db: DatabaseSync,
  email: string,
  op: 'upsert' | 'delete',
  userObj?: AuthorizedUser | null,
): Promise<boolean> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) return false;

  const { firestore } = ensureAdminHandles();
  if (!firestore) return false;

  const docId = emailToDocKey(cleanEmail);
  const ref = firestore.collection('staffAccess').doc(docId);

  try {
    if (op === 'delete') {
      await ref.delete();
    } else if (userObj) {
      await ref.set(
        {
          ownerId: sanitizeId(userObj.createdByUid, 'well_spa_api'),
          email: cleanEmail,
          fullName: sanitizeStr(userObj.fullName, 120, cleanEmail) || cleanEmail,
          role: userObj.role,
          isPrimaryAdmin: Boolean(userObj.isPrimaryAdmin),
          active: Boolean(userObj.active),
          permissions: userObj.permissions,
          createdAt: toTimestampOrServer(userObj.createdAt),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: false },
      );
    }

    const activeEmails = sanitizeMemberEmails([], getActiveMemberEmailsFromSqlite(db));
    const studioRef = firestore.collection('studios').doc(SHARED_STUDIO_ID);
    const studioSnap = await studioRef.get();
    if (studioSnap.exists) {
      await studioRef.update({
        memberEmails: activeEmails,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    db.prepare('DELETE FROM pending_user_ops WHERE lower(email) = ?').run(cleanEmail);
    adminConnected = true;
    lastErrorCode = null;
    lastErrorMessage = null;
    lastSyncAt = new Date().toISOString();
    return true;
  } catch (err) {
    const info = classifyAdminError(err);
    adminConnected = false;
    lastErrorCode = info.code;
    lastErrorMessage = info.message;
    return false;
  }
}

export async function purgeSimulationFromFirestoreAdmin(): Promise<number> {
  const { firestore } = ensureAdminHandles();
  if (!firestore) return 0;

  let deleted = 0;
  try {
    for (const [colName, ids] of Object.entries(SIMULATION_RECORD_IDS)) {
      for (const id of ids) {
        const ref = firestore
          .collection('studios')
          .doc(SHARED_STUDIO_ID)
          .collection(colName)
          .doc(id);
        const snap = await ref.get();
        if (snap.exists) {
          await ref.delete();
          deleted += 1;
        }
        if (colName === 'services' || colName === 'rooms' || colName === 'staff' || colName === 'appointments') {
          const pubSub = colName === 'appointments' ? 'bookedSlots' : colName;
          await firestore
            .collection('publicCatalog')
            .doc(SHARED_STUDIO_ID)
            .collection(pubSub)
            .doc(id)
            .delete()
            .catch(() => {});
        }
      }
    }
    adminConnected = true;
    lastErrorCode = null;
    lastErrorMessage = null;
    lastSyncAt = new Date().toISOString();
  } catch (err) {
    const info = classifyAdminError(err);
    adminConnected = false;
    lastErrorCode = info.code;
    lastErrorMessage = info.message;
  }
  return deleted;
}

export async function syncWithFirestoreAdmin(
  db: DatabaseSync,
  options?: {
    normalizePermissions: (
      raw: unknown,
      role: AuthorizedUserRole,
      isPrimary: boolean,
    ) => UserPermissions;
    createPlaceholderPasswordHash: () => string;
    onRemoteDataApplied?: () => void;
  },
): Promise<FirestoreAdminStatus> {
  if (activeSyncPromise) return activeSyncPromise;

  activeSyncPromise = (async (): Promise<FirestoreAdminStatus> => {
    const { cfg, firestore } = ensureAdminHandles();
    if (!firestore) {
      adminConnected = false;
      lastErrorCode = 'NOT_CONFIGURED';
      lastErrorMessage = 'Firebase configuration is missing or using placeholder values.';
      return getFirestoreAdminStatus();
    }

    try {
      const studioRef = firestore.collection('studios').doc(SHARED_STUDIO_ID);
      const studioSnap = await studioRef.get();
      const memberEmails = getActiveMemberEmailsFromSqlite(db);

      // 1. Flush any locally queued record ops first so local changes are never lost
      const pendingOps = db
        .prepare('SELECT collection, id, op FROM pending_cloud_ops')
        .all() as Array<{ collection: string; id: string; op: 'upsert' | 'delete' }>;

      for (const row of pendingOps) {
        if (!ALL_SYNC_COLLECTIONS.includes(row.collection as SyncCollectionName)) {
          db.prepare('DELETE FROM pending_cloud_ops WHERE collection = ? AND id = ?').run(
            row.collection,
            row.id,
          );
          continue;
        }
        if (row.op === 'delete') {
          await pushRecordToFirestoreAdmin(db, row.collection, row.id, 'delete');
        } else {
          const recRow = db
            .prepare('SELECT data_json FROM studio_records WHERE collection = ? AND id = ?')
            .get(row.collection, row.id) as { data_json: string } | undefined;
          if (recRow) {
            const parsed = JSON.parse(recRow.data_json) as Record<string, unknown>;
            await pushRecordToFirestoreAdmin(db, row.collection, row.id, 'upsert', parsed);
          } else {
            db.prepare('DELETE FROM pending_cloud_ops WHERE collection = ? AND id = ?').run(
              row.collection,
              row.id,
            );
          }
        }
      }

      // 2. Flush any locally queued user ops
      const pendingUserOps = db
        .prepare('SELECT email, op FROM pending_user_ops')
        .all() as Array<{ email: string; op: 'upsert' | 'delete' }>;
      for (const uOp of pendingUserOps) {
        const cleanEmail = uOp.email.trim().toLowerCase();
        if (uOp.op === 'delete') {
          await pushStaffAccessToFirestoreAdmin(db, cleanEmail, 'delete');
        } else {
          const userRow = db
            .prepare('SELECT * FROM app_users WHERE lower(email) = ?')
            .get(cleanEmail) as
            | {
                id: string;
                email: string;
                full_name: string;
                role: string;
                is_primary: number;
                active: number;
                permissions_json: string;
                created_by_uid: string;
                created_by_email: string;
                created_at: string;
                updated_at: string;
              }
            | undefined;
          if (userRow && options) {
            const role: AuthorizedUserRole =
              userRow.role === 'admin' || userRow.role === 'manager' ? userRow.role : 'staff';
            const isPrimary = userRow.is_primary === 1;
            let parsedPerms: unknown = null;
            try {
              parsedPerms = JSON.parse(userRow.permissions_json);
            } catch {
              parsedPerms = null;
            }
            const userObj: AuthorizedUser = {
              id: userRow.id,
              uid: userRow.id,
              email: userRow.email,
              fullName: userRow.full_name,
              role,
              isPrimaryAdmin: isPrimary,
              active: userRow.active === 1,
              permissions: options.normalizePermissions(parsedPerms, role, isPrimary),
              createdByUid: userRow.created_by_uid,
              createdByEmail: userRow.created_by_email,
              createdAt: userRow.created_at,
              updatedAt: userRow.updated_at,
            };
            await pushStaffAccessToFirestoreAdmin(db, cleanEmail, 'upsert', userObj);
          } else {
            db.prepare('DELETE FROM pending_user_ops WHERE lower(email) = ?').run(cleanEmail);
          }
        }
      }

      // 3. Reconcile studio & collections between Firestore and SQLite
      const now = new Date().toISOString();
      const localStudioRow = db
        .prepare('SELECT data_json FROM studios WHERE id = ?')
        .get(SHARED_STUDIO_ID) as { data_json: string } | undefined;

      if (!studioSnap.exists) {
        if (localStudioRow) {
          const localStudio = JSON.parse(localStudioRow.data_json) as Studio;
          await studioRef.set(buildAdminStudioDoc(localStudio, memberEmails));
          await firestore
            .collection('publicCatalog')
            .doc(SHARED_STUDIO_ID)
            .set({
              name: sanitizeStr(localStudio.name, 120, VENUE_DEFAULTS.name) || VENUE_DEFAULTS.name,
              venueName:
                sanitizeStr(localStudio.venueName, 160, VENUE_DEFAULTS.venueName) ||
                VENUE_DEFAULTS.venueName,
              tagline: sanitizeStr(localStudio.tagline, 200, VENUE_DEFAULTS.tagline),
              timezone:
                sanitizeStr(localStudio.timezone, 64, VENUE_DEFAULTS.timezone) ||
                VENUE_DEFAULTS.timezone,
              currency:
                sanitizeStr(localStudio.currency, 8, VENUE_DEFAULTS.currency) ||
                VENUE_DEFAULTS.currency,
              updatedAt: FieldValue.serverTimestamp(),
            });

          for (const colName of ALL_SYNC_COLLECTIONS) {
            const rows = db
              .prepare('SELECT id, data_json FROM studio_records WHERE collection = ?')
              .all(colName) as Array<{ id: string; data_json: string }>;
            for (const row of rows) {
              if (SIMULATION_ID_SET.has(row.id)) continue;
              const rec = JSON.parse(row.data_json) as Record<string, unknown>;
              await pushRecordToFirestoreAdmin(db, colName, row.id, 'upsert', rec);
            }
          }
        }
      } else {
        // Pull Firestore studio & collections into SQLite (preserving local passwords)
        const remoteStudioRaw = studioSnap.data() ?? {};
        const remoteStudio: Studio = {
          id: SHARED_STUDIO_ID,
          ownerId: String(remoteStudioRaw.ownerId ?? 'well_spa_api'),
          memberUids: Array.isArray(remoteStudioRaw.memberUids)
            ? (remoteStudioRaw.memberUids as string[])
            : ['well_spa_api'],
          memberEmails: Array.isArray(remoteStudioRaw.memberEmails)
            ? (remoteStudioRaw.memberEmails as string[])
            : memberEmails,
          name: String(remoteStudioRaw.name ?? VENUE_DEFAULTS.name),
          venueName: String(remoteStudioRaw.venueName ?? VENUE_DEFAULTS.venueName),
          tagline: String(remoteStudioRaw.tagline ?? VENUE_DEFAULTS.tagline),
          timezone: String(remoteStudioRaw.timezone ?? VENUE_DEFAULTS.timezone),
          currency: String(remoteStudioRaw.currency ?? VENUE_DEFAULTS.currency),
          address: String(remoteStudioRaw.address ?? VENUE_DEFAULTS.address),
          phone: String(remoteStudioRaw.phone ?? VENUE_DEFAULTS.phone),
          contactEmail: String(remoteStudioRaw.contactEmail ?? VENUE_DEFAULTS.contactEmail),
          telegramContacts: String(
            remoteStudioRaw.telegramContacts ?? VENUE_DEFAULTS.telegramContacts,
          ),
          telegramChannel: String(
            remoteStudioRaw.telegramChannel ?? VENUE_DEFAULTS.telegramChannel,
          ),
          seeded: false,
          createdAt: convertAdminTimestampToIso(remoteStudioRaw.createdAt),
          updatedAt: convertAdminTimestampToIso(remoteStudioRaw.updatedAt),
        };
        db.prepare('INSERT OR REPLACE INTO studios (id, data_json, updated_at) VALUES (?, ?, ?)').run(
          SHARED_STUDIO_ID,
          JSON.stringify(remoteStudio),
          now,
        );

        await firestore
          .collection('publicCatalog')
          .doc(SHARED_STUDIO_ID)
          .set({
            name: sanitizeStr(remoteStudio.name, 120, VENUE_DEFAULTS.name) || VENUE_DEFAULTS.name,
            venueName:
              sanitizeStr(remoteStudio.venueName, 160, VENUE_DEFAULTS.venueName) ||
              VENUE_DEFAULTS.venueName,
            tagline: sanitizeStr(remoteStudio.tagline, 200, VENUE_DEFAULTS.tagline),
            timezone:
              sanitizeStr(remoteStudio.timezone, 64, VENUE_DEFAULTS.timezone) ||
              VENUE_DEFAULTS.timezone,
            currency:
              sanitizeStr(remoteStudio.currency, 8, VENUE_DEFAULTS.currency) ||
              VENUE_DEFAULTS.currency,
            updatedAt: FieldValue.serverTimestamp(),
          });

        const upsertStmt = db.prepare(
          'INSERT OR REPLACE INTO studio_records (collection, id, data_json, updated_at) VALUES (?, ?, ?, ?)',
        );

        for (const colName of ALL_SYNC_COLLECTIONS) {
          const snap = await studioRef.collection(colName).get();
          const remoteIds = new Set<string>();
          for (const docSnap of snap.docs) {
            if (SIMULATION_ID_SET.has(docSnap.id)) continue;
            remoteIds.add(docSnap.id);
            const raw = docSnap.data();
            const plain: Record<string, unknown> = {
              ...raw,
              id: docSnap.id,
              createdAt: convertAdminTimestampToIso(raw.createdAt),
              updatedAt: convertAdminTimestampToIso(raw.updatedAt),
            };
            if (colName === 'clients') {
              const existingRow = db
                .prepare('SELECT data_json FROM studio_records WHERE collection = ? AND id = ?')
                .get('clients', docSnap.id) as { data_json: string } | undefined;
              const existingPasswordHash = existingRow
                ? (JSON.parse(existingRow.data_json) as { passwordHash?: string }).passwordHash
                : undefined;
              if (existingPasswordHash) {
                plain.passwordHash = existingPasswordHash;
              }
            }
            upsertStmt.run(colName, docSnap.id, JSON.stringify(plain), now);
          }

          // If local SQLite has non-simulation records not yet in Firestore, push them up
          const localRows = db
            .prepare('SELECT id, data_json FROM studio_records WHERE collection = ?')
            .all(colName) as Array<{ id: string; data_json: string }>;
          for (const localRow of localRows) {
            if (SIMULATION_ID_SET.has(localRow.id)) continue;
            if (!remoteIds.has(localRow.id)) {
              const parsed = JSON.parse(localRow.data_json) as Record<string, unknown>;
              await pushRecordToFirestoreAdmin(db, colName, localRow.id, 'upsert', parsed);
            }
          }
        }

        // 4. Sync staffAccess collection with SQLite app_users
        if (options) {
          const staffAccessSnap = await firestore.collection('staffAccess').get();
          const remoteEmails = new Set<string>();
          for (const docSnap of staffAccessSnap.docs) {
            const raw = docSnap.data();
            const cleanEmail = String(raw.email ?? '').trim().toLowerCase();
            if (!cleanEmail || !cleanEmail.includes('@')) continue;
            remoteEmails.add(cleanEmail);
            if (Boolean(raw.isPrimaryAdmin) || cleanEmail === PRIMARY_ADMIN_EMAIL.toLowerCase()) {
              continue;
            }
            const role: AuthorizedUserRole =
              raw.role === 'admin' || raw.role === 'manager' ? raw.role : 'staff';
            const perms = options.normalizePermissions(raw.permissions, role, false);
            const existingUser = db
              .prepare('SELECT id FROM app_users WHERE lower(email) = ?')
              .get(cleanEmail) as { id: string } | undefined;
            if (!existingUser) {
              const uid = `usr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
              db.prepare(
                `INSERT INTO app_users (
                  id, email, full_name, password_hash, role, is_primary, active,
                  permissions_json, created_by_uid, created_by_email, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
              ).run(
                uid,
                cleanEmail,
                sanitizeStr(raw.fullName, 120, cleanEmail) || cleanEmail,
                options.createPlaceholderPasswordHash(),
                role,
                raw.active ? 1 : 0,
                JSON.stringify(perms),
                'firestore_admin',
                PRIMARY_ADMIN_EMAIL,
                convertAdminTimestampToIso(raw.createdAt),
                now,
              );
            } else {
              db.prepare(
                `UPDATE app_users
                 SET full_name = ?, role = ?, active = ?, permissions_json = ?, updated_at = ?
                 WHERE id = ?`,
              ).run(
                sanitizeStr(raw.fullName, 120, cleanEmail) || cleanEmail,
                role,
                raw.active ? 1 : 0,
                JSON.stringify(perms),
                now,
                existingUser.id,
              );
            }
          }

          // Push any local users not yet in staffAccess
          const localUsers = db
            .prepare('SELECT * FROM app_users')
            .all() as Array<{
            id: string;
            email: string;
            full_name: string;
            role: string;
            is_primary: number;
            active: number;
            permissions_json: string;
            created_by_uid: string;
            created_by_email: string;
            created_at: string;
            updated_at: string;
          }>;
          for (const u of localUsers) {
            const clean = u.email.trim().toLowerCase();
            if (!clean || !clean.includes('@')) continue;
            if (!remoteEmails.has(clean)) {
              const role: AuthorizedUserRole =
                u.role === 'admin' || u.role === 'manager' ? u.role : 'staff';
              const isPrimary = u.is_primary === 1;
              let parsedPerms: unknown = null;
              try {
                parsedPerms = JSON.parse(u.permissions_json);
              } catch {
                parsedPerms = null;
              }
              await pushStaffAccessToFirestoreAdmin(db, clean, 'upsert', {
                id: u.id,
                uid: u.id,
                email: clean,
                fullName: u.full_name,
                role,
                isPrimaryAdmin: isPrimary,
                active: u.active === 1,
                permissions: options.normalizePermissions(parsedPerms, role, isPrimary),
                createdByUid: u.created_by_uid,
                createdByEmail: u.created_by_email,
                createdAt: u.created_at,
                updatedAt: u.updated_at,
              });
            }
          }
        }
      }

      adminConnected = true;
      lastErrorCode = null;
      lastErrorMessage = null;
      lastSyncAt = new Date().toISOString();
      options?.onRemoteDataApplied?.();
      return {
        configured: true,
        connected: true,
        mode: 'admin_sdk',
        projectId: cfg.projectId,
        databaseId: cfg.firestoreDatabaseId,
        lastSyncAt,
        errorCode: null,
        error: null,
      };
    } catch (err) {
      const info = classifyAdminError(err);
      adminConnected = false;
      lastErrorCode = info.code;
      lastErrorMessage = info.message;
      return getFirestoreAdminStatus();
    }
  })().finally(() => {
    activeSyncPromise = null;
  });

  return activeSyncPromise;
}
