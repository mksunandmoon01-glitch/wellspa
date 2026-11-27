import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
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
  ServiceCategory,
  SessionUser,
  SpaRoom,
  SpaService,
  StaffMember,
  Studio,
  UserPermissions,
} from '../types/spa';

export interface CreateAppointmentInput {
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
}

export interface CreateClientInput {
  fullName: string;
  email: string;
  phone: string;
  notes: string;
  preferredTherapistId: string;
  membershipTierId: string;
  smsOptIn: boolean;
  emailOptIn: boolean;
  password?: string;
}

export interface CreateStaffInput {
  name: string;
  role: string;
  specialty: string;
  bio: string;
  avatarUrl: string;
  assignedRoomId?: string;
  assignedRoom: string;
  workDays: string[];
  shiftStart: string;
  shiftEnd: string;
  breakStart: string;
  breakEnd: string;
}

export interface CreateServiceInput {
  name: string;
  category: ServiceCategory;
  durationMinutes: number;
  bufferMinutes: number;
  price: number;
  roomType: string;
  description: string;
}

export interface CreateTierInput {
  name: string;
  targetAudience: string;
  monthlyPrice: number;
  creditsPerMonth: number;
  retailDiscountPercent: number;
  priorityWindowHours: number;
  perksSummary: string;
}

export interface SmtpStatus {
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

export interface IndependentDatabaseStatus {
  ok: boolean;
  mode: 'independent_sqlite';
  checkedAt: string;
  sqlite: {
    connected: boolean;
    engine: string;
    usersCount: number;
    studiosCount: number;
    recordsCount: number;
    auditLogsCount: number;
    dbSizeBytes: number;
  };
}

export interface SecurityAuditLog {
  id: string;
  eventType: string;
  actorEmail: string;
  ipAddress: string;
  details: string;
  createdAt: string;
}

interface StudioSnapshotState {
  studio: Studio | null;
  rooms: SpaRoom[];
  services: SpaService[];
  staff: StaffMember[];
  membershipTiers: MembershipTier[];
  clients: Client[];
  appointments: Appointment[];
  notificationRules: NotificationRule[];
  notificationLogs: NotificationLog[];
  creditDeductions: CreditDeduction[];
}

interface ToastMessage {
  id: string;
  title: string;
  detail?: string;
  tone: 'success' | 'info' | 'error';
}

interface StudioContextValue {
  user: SessionUser | null;
  clientUser: ClientSessionProfile | null;
  clientAppointments: Appointment[];
  clientNotifications: NotificationLog[];
  authReady: boolean;
  isPrimaryAdmin: boolean;
  isAdmin: boolean;
  hasPermission: (key: PermissionKey) => boolean;
  authError: string | null;
  clearAuthError: () => void;
  sessionExpiresAt: number | null;
  authorizedUsers: AuthorizedUser[];
  loadingData: boolean;
  seeding: boolean;
  studio: Studio | null;
  rooms: SpaRoom[];
  services: SpaService[];
  staff: StaffMember[];
  membershipTiers: MembershipTier[];
  clients: Client[];
  appointments: Appointment[];
  notificationRules: NotificationRule[];
  notificationLogs: NotificationLog[];
  creditDeductions: CreditDeduction[];
  toasts: ToastMessage[];
  dismissToast: (id: string) => void;
  pushToast: (title: string, detail?: string, tone?: 'success' | 'info' | 'error') => void;
  signInWithCredentials: (
    email: string,
    password: string,
  ) => Promise<{ ok: boolean; accountType?: 'staff' | 'client'; error?: string }>;
  changeOwnPassword: (currentPassword: string, newPassword: string) => Promise<void>;
  signOutUser: () => Promise<void>;
  signUpClientAccount: (input: {
    fullName: string;
    email: string;
    phone: string;
    password: string;
  }) => Promise<{ ok: boolean; error?: string; client?: ClientSessionProfile }>;
  signOutClient: () => Promise<void>;
  getClientAuthHeader: () => Record<string, string>;
  refreshClientPortalData: () => Promise<void>;
  applyClientPortalPayload: (payload: {
    clientToken?: string;
    sessionExpiresAt?: number | null;
    client?: ClientSessionProfile | null;
    appointments?: Appointment[];
    notificationLogs?: NotificationLog[];
  }) => void;
  cancelClientAppointment: (appointmentId: string) => Promise<void>;
  createAuthorizedUser: (input: {
    email: string;
    fullName: string;
    password: string;
    role: AuthorizedUserRole;
    permissions: UserPermissions;
    active?: boolean;
  }) => Promise<void>;
  updateAuthorizedUser: (
    userUid: string,
    updates: {
      fullName?: string;
      role?: AuthorizedUserRole;
      permissions?: UserPermissions;
      active?: boolean;
      password?: string;
    },
  ) => Promise<void>;
  toggleAuthorizedUserActive: (userUid: string, active: boolean) => Promise<void>;
  deleteAuthorizedUser: (userUid: string) => Promise<void>;
  clearNonAdminUsers: () => Promise<number>;
  createAppointment: (input: CreateAppointmentInput) => Promise<string>;
  updateAppointmentStatus: (appointmentId: string, status: AppointmentStatus) => Promise<void>;
  rescheduleAppointment: (
    appointmentId: string,
    updates: {
      serviceId?: string;
      staffId: string;
      staffName: string;
      roomName: string;
      date: string;
      startTime: string;
      notes: string;
    },
  ) => Promise<void>;
  toggleStaffDuty: (staffId: string, onDuty: boolean) => Promise<void>;
  updateStaffSchedule: (
    staffId: string,
    updates: {
      workDays: string[];
      shiftStart: string;
      shiftEnd: string;
      breakStart: string;
      breakEnd: string;
      assignedRoomId?: string;
      assignedRoom: string;
      onDuty: boolean;
    },
  ) => Promise<void>;
  updateStaffProfile: (
    staffId: string,
    updates: {
      name: string;
      role: string;
      specialty: string;
      bio: string;
      avatarUrl: string;
    },
  ) => Promise<void>;
  createStaffMember: (input: CreateStaffInput) => Promise<void>;
  createRoom: (input: { name: string; roomType: string; notes: string }) => Promise<SpaRoom>;
  updateRoom: (
    roomId: string,
    updates: { name?: string; roomType?: string; active?: boolean; notes?: string },
  ) => Promise<void>;
  deleteRoom: (roomId: string) => Promise<void>;
  createMembershipTier: (input: CreateTierInput) => Promise<void>;
  updateMembershipTier: (
    tierId: string,
    updates: Partial<CreateTierInput> & { active?: boolean },
  ) => Promise<void>;
  deleteMembershipTier: (tierId: string) => Promise<void>;
  createClient: (input: CreateClientInput) => Promise<string>;
  assignClientMembership: (clientId: string, tierId: string) => Promise<void>;
  updateClientMembershipStatus: (clientId: string, status: MembershipStatus) => Promise<void>;
  adjustClientCredits: (clientId: string, delta: number) => Promise<void>;
  setClientCredits: (clientId: string, exactCredits: number) => Promise<void>;
  deductClientCredits: (
    clientId: string,
    input: {
      creditsToDeduct: number;
      category: 'Massage' | 'Order Item' | 'Service';
      description: string;
      date?: string;
    },
  ) => Promise<void>;
  updateClientPortalPassword: (clientId: string, password: string, email?: string) => Promise<void>;
  renewClientMembership: (clientId: string, nextRenewalDate: string) => Promise<void>;
  toggleNotificationRule: (ruleId: string, enabled: boolean) => Promise<void>;
  updateNotificationRule: (
    ruleId: string,
    updates: {
      channel: NotificationRule['channel'];
      timingLabel: string;
      enabled: boolean;
      subjectTemplate: string;
      bodyTemplate: string;
    },
  ) => Promise<void>;
  dispatchScheduledNotification: (logId: string) => Promise<void>;
  dispatchAllPendingNotifications: () => Promise<number>;
  sendManualNotification: (params: {
    clientId: string;
    channel: NotificationChannel;
    subject: string;
    messageBody: string;
    appointmentId?: string;
  }) => Promise<void>;
  getSmtpStatus: () => Promise<SmtpStatus>;
  saveSmtpSettings: (params: {
    enabled: boolean;
    port: number;
    smtpUser: string;
    smtpAppPassword?: string;
    fromName: string;
    verify?: boolean;
  }) => Promise<SmtpStatus>;
  sendTestSmtpEmail: (to?: string) => Promise<SmtpStatus>;
  clearSmtpSettings: () => Promise<SmtpStatus>;
  createService: (input: CreateServiceInput) => Promise<void>;
  updateService: (
    serviceId: string,
    updates: Partial<CreateServiceInput> & { active?: boolean },
  ) => Promise<void>;
  deleteService: (serviceId: string) => Promise<void>;
  toggleServiceActive: (serviceId: string, active: boolean) => Promise<void>;
  databaseStatus: IndependentDatabaseStatus | null;
  refreshDatabaseStatus: () => Promise<void>;
  getSecurityAuditLogs: () => Promise<SecurityAuditLog[]>;
  downloadDatabaseBackup: () => Promise<void>;
  restoreDatabaseBackup: (backupPayload: unknown) => Promise<number>;
  clearSimulationData: () => Promise<void>;
}

const StudioContext = createContext<StudioContextValue | null>(null);
const LEGACY_TOKEN_STORAGE_KEY = 'wellspa_auth_token';
const LEGACY_CLIENT_TOKEN_STORAGE_KEY = 'wellspa_client_token';

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function StudioProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [clientUser, setClientUser] = useState<ClientSessionProfile | null>(null);
  const [clientAppointments, setClientAppointments] = useState<Appointment[]>([]);
  const [clientNotifications, setClientNotifications] = useState<NotificationLog[]>([]);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [sessionExpiresAt, setSessionExpiresAt] = useState<number | null>(null);
  const [clientSessionExpiresAt, setClientSessionExpiresAt] = useState<number | null>(null);
  const [authorizedUsers, setAuthorizedUsers] = useState<AuthorizedUser[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [seeding] = useState(false);

  // Hold bearer tokens strictly in React memory (never persisted to localStorage/sessionStorage)
  const staffTokenRef = useRef<string | null>(null);
  const clientTokenRef = useRef<string | null>(null);

  const [studio, setStudio] = useState<Studio | null>(null);
  const [rooms, setRooms] = useState<SpaRoom[]>([]);
  const [services, setServices] = useState<SpaService[]>([]);
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [membershipTiers, setMembershipTiers] = useState<MembershipTier[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [notificationRules, setNotificationRules] = useState<NotificationRule[]>([]);
  const [notificationLogs, setNotificationLogs] = useState<NotificationLog[]>([]);
  const [creditDeductions, setCreditDeductions] = useState<CreditDeduction[]>([]);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [databaseStatus, setDatabaseStatus] = useState<IndependentDatabaseStatus | null>(null);

  const latestStateRef = useRef<StudioSnapshotState>({
    studio: null,
    rooms: [],
    services: [],
    staff: [],
    membershipTiers: [],
    clients: [],
    appointments: [],
    notificationRules: [],
    notificationLogs: [],
    creditDeductions: [],
  });

  useEffect(() => {
    latestStateRef.current = {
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
    };
  }, [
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
  ]);

  const authorizedUsersRef = useRef<AuthorizedUser[]>([]);

  useEffect(() => {
    authorizedUsersRef.current = authorizedUsers;
  }, [authorizedUsers]);

  const clearAuthError = () => setAuthError(null);

  const pushToast = useCallback(
    (title: string, detail?: string, tone: 'success' | 'info' | 'error' = 'success') => {
      const id = makeId('toast');
      setToasts((prev) => [...prev.slice(-3), { id, title, detail, tone }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4200);
    },
    [],
  );

  const dismissToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  const resetSessionState = useCallback((errorMsg?: string) => {
    staffTokenRef.current = null;
    setUser(null);
    setSessionExpiresAt(null);
    setAuthorizedUsers([]);
    setStudio(null);
    setRooms([]);
    setServices([]);
    setStaff([]);
    setMembershipTiers([]);
    setClients([]);
    setAppointments([]);
    setNotificationRules([]);
    setNotificationLogs([]);
    setCreditDeductions([]);
    setLoadingData(false);
    if (errorMsg) setAuthError(errorMsg);
  }, []);

  const apiFetch = useCallback(
    async <T,>(url: string, init?: RequestInit): Promise<T> => {
      const headers = new Headers(init?.headers);
      headers.set('X-Requested-With', 'XMLHttpRequest');
      if (staffTokenRef.current) {
        headers.set('Authorization', `Bearer ${staffTokenRef.current}`);
      }
      if (init?.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }

      const res = await fetch(url, { ...init, headers, credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as { error?: string } & T;

      if (res.status === 401) {
        resetSessionState(data.error || 'Your 8-hour login session has ended. Please sign in again with your password.');
        throw new Error(data.error || 'Session expired');
      }
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      return data;
    },
    [resetSessionState],
  );

  const refreshDatabaseStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/database/status', { credentials: 'same-origin' });
      const data = (await res.json().catch(() => null)) as IndependentDatabaseStatus | null;
      if (data && data.sqlite) {
        setDatabaseStatus(data);
      }
    } catch {
      // Leave current status untouched if server ping fails momentarily
    }
  }, []);

  const loadStudioData = useCallback(
    async (activeUser: SessionUser) => {
      setLoadingData(true);
      try {
        const boot = await apiFetch<{
          studio: Studio | null;
          rooms: SpaRoom[];
          services: SpaService[];
          staff: StaffMember[];
          membershipTiers: MembershipTier[];
          clients: Client[];
          appointments: Appointment[];
          notificationRules: NotificationRule[];
          notificationLogs: NotificationLog[];
          creditDeductions?: CreditDeduction[];
        }>('/api/studio/bootstrap');
        setStudio(boot.studio);
        setRooms(boot.rooms ?? []);
        setServices(boot.services);
        setStaff(boot.staff);
        setMembershipTiers(boot.membershipTiers);
        setClients(boot.clients);
        setAppointments(boot.appointments);
        setNotificationRules(boot.notificationRules);
        setNotificationLogs(boot.notificationLogs);
        setCreditDeductions(boot.creditDeductions ?? []);
        latestStateRef.current = {
          studio: boot.studio,
          rooms: boot.rooms ?? [],
          services: boot.services,
          staff: boot.staff,
          membershipTiers: boot.membershipTiers,
          clients: boot.clients,
          appointments: boot.appointments,
          notificationRules: boot.notificationRules,
          notificationLogs: boot.notificationLogs,
          creditDeductions: boot.creditDeductions ?? [],
        };

        if (activeUser.isPrimaryAdmin || activeUser.permissions.users) {
          const userRes = await apiFetch<{ users: AuthorizedUser[] }>('/api/users');
          setAuthorizedUsers(userRes.users);
          authorizedUsersRef.current = userRes.users;
        } else {
          setAuthorizedUsers([]);
          authorizedUsersRef.current = [];
        }

        await refreshDatabaseStatus();
      } catch (err) {
        pushToast(
          'Unable to load workspace',
          err instanceof Error ? err.message : 'Please try again',
          'error',
        );
      } finally {
        setLoadingData(false);
      }
    },
    [apiFetch, pushToast, refreshDatabaseStatus],
  );

  const refreshUsersList = useCallback(async (): Promise<AuthorizedUser[]> => {
    const res = await apiFetch<{ users: AuthorizedUser[] }>('/api/users');
    setAuthorizedUsers(res.users);
    authorizedUsersRef.current = res.users;
    return res.users;
  }, [apiFetch]);

  const refreshBootstrap = useCallback(async (): Promise<StudioSnapshotState> => {
    const boot = await apiFetch<{
      studio: Studio | null;
      rooms: SpaRoom[];
      services: SpaService[];
      staff: StaffMember[];
      membershipTiers: MembershipTier[];
      clients: Client[];
      appointments: Appointment[];
      notificationRules: NotificationRule[];
      notificationLogs: NotificationLog[];
      creditDeductions?: CreditDeduction[];
    }>('/api/studio/bootstrap');
    const nextState: StudioSnapshotState = {
      studio: boot.studio,
      rooms: boot.rooms ?? [],
      services: boot.services,
      staff: boot.staff,
      membershipTiers: boot.membershipTiers,
      clients: boot.clients,
      appointments: boot.appointments,
      notificationRules: boot.notificationRules,
      notificationLogs: boot.notificationLogs,
      creditDeductions: boot.creditDeductions ?? [],
    };
    setStudio(nextState.studio);
    setRooms(nextState.rooms);
    setServices(nextState.services);
    setStaff(nextState.staff);
    setMembershipTiers(nextState.membershipTiers);
    setClients(nextState.clients);
    setAppointments(nextState.appointments);
    setNotificationRules(nextState.notificationRules);
    setNotificationLogs(nextState.notificationLogs);
    setCreditDeductions(nextState.creditDeductions);
    latestStateRef.current = nextState;
    return nextState;
  }, [apiFetch]);

  const apiFetchRef = useRef(apiFetch);
  useEffect(() => {
    apiFetchRef.current = apiFetch;
  }, [apiFetch]);

  const refreshUsersListRef = useRef(refreshUsersList);
  useEffect(() => {
    refreshUsersListRef.current = refreshUsersList;
  }, [refreshUsersList]);

  const refreshBootstrapRef = useRef(refreshBootstrap);
  useEffect(() => {
    refreshBootstrapRef.current = refreshBootstrap;
  }, [refreshBootstrap]);

  const refreshDatabaseStatusRef = useRef(refreshDatabaseStatus);
  useEffect(() => {
    refreshDatabaseStatusRef.current = refreshDatabaseStatus;
  }, [refreshDatabaseStatus]);

  const activeUserUid = user?.uid ?? null;

  // Cross-tab & backend real-time SSE listener (authenticated via HttpOnly session cookie)
  useEffect(() => {
    if (!activeUserUid) return;

    let refreshTimer: number | null = null;
    const es = new EventSource('/api/studio/events', { withCredentials: true });
    const onStudioUpdate = (event: MessageEvent) => {
      let reason = '';
      try {
        const payload = JSON.parse(event.data) as { reason?: string };
        reason = payload.reason ?? '';
      } catch {
        // Ignore parse error
      }
      if (refreshTimer) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshBootstrapRef.current().catch(() => {});
        if (reason === 'database-restore' || reason === 'clear-simulation') {
          refreshDatabaseStatusRef.current().catch(() => {});
        }
      }, 200);
    };
    es.addEventListener('studio_update', onStudioUpdate as EventListener);
    return () => {
      if (refreshTimer) window.clearTimeout(refreshTimer);
      es.removeEventListener('studio_update', onStudioUpdate as EventListener);
      es.close();
    };
  }, [activeUserUid]);

  useEffect(() => {
    // Purge any legacy browser-stored tokens so sessions remain strictly in memory + HttpOnly cookies
    try {
      window.localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_CLIENT_TOKEN_STORAGE_KEY);
    } catch {
      // Ignore storage restrictions in embedded iframes
    }

    let cancelled = false;
    async function checkSession() {
      try {
        const res = await fetch('/api/auth/session', { credentials: 'same-origin' });
        const data = (await res.json()) as {
          user: SessionUser | null;
          sessionExpiresAt: number | null;
          expired?: boolean;
        };
        if (cancelled) return;
        if (data.user) {
          clientTokenRef.current = null;
          setClientUser(null);
          setClientSessionExpiresAt(null);
          setClientAppointments([]);
          setClientNotifications([]);
          setUser(data.user);
          setSessionExpiresAt(data.sessionExpiresAt);
          setAuthError(null);
          await loadStudioData(data.user);
        } else {
          if (data.expired) {
            staffTokenRef.current = null;
            setAuthError('Your 8-hour login session has ended. Please sign in again with your password.');
          }
          setUser(null);
          setSessionExpiresAt(null);

          const clientRes = await fetch('/api/client/session', { credentials: 'same-origin' });
          if (!cancelled && clientRes.ok) {
            const clientData = (await clientRes.json()) as {
              client: ClientSessionProfile | null;
              sessionExpiresAt?: number | null;
              appointments?: Appointment[];
              notificationLogs?: NotificationLog[];
            };
            if (clientData.client) {
              setClientUser(clientData.client);
              setClientSessionExpiresAt(clientData.sessionExpiresAt ?? null);
              setClientAppointments(clientData.appointments ?? []);
              setClientNotifications(clientData.notificationLogs ?? []);
            } else {
              clientTokenRef.current = null;
              setClientUser(null);
              setClientSessionExpiresAt(null);
              setClientAppointments([]);
              setClientNotifications([]);
            }
          }
        }
      } catch {
        if (!cancelled) {
          setAuthError('Unable to reach workspace server.');
        }
      } finally {
        if (!cancelled) setAuthReady(true);
      }
    }
    checkSession();
    return () => {
      cancelled = true;
    };
  }, [loadStudioData]);

  useEffect(() => {
    if (!user || !sessionExpiresAt) return;
    const remaining = sessionExpiresAt - Date.now();
    if (remaining <= 0) {
      resetSessionState('Your 8-hour login session has ended. Please sign in again with your password.');
      return;
    }
    const timer = window.setTimeout(() => {
      resetSessionState('Your 8-hour login session has ended. Please sign in again with your password.');
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [user, sessionExpiresAt, resetSessionState]);

  useEffect(() => {
    if (!clientUser || !clientSessionExpiresAt) return;
    const clearClient = () => {
      clientTokenRef.current = null;
      setClientUser(null);
      setClientSessionExpiresAt(null);
      setClientAppointments([]);
      setClientNotifications([]);
      setAuthError('Your 8-hour login session has ended. Please sign in again with your password.');
    };
    const remaining = clientSessionExpiresAt - Date.now();
    if (remaining <= 0) {
      clearClient();
      return;
    }
    const timer = window.setTimeout(clearClient, remaining);
    return () => window.clearTimeout(timer);
  }, [clientUser, clientSessionExpiresAt]);

  const applyClientPortalPayload = useCallback(
    (payload: {
      clientToken?: string;
      sessionExpiresAt?: number | null;
      client?: ClientSessionProfile | null;
      appointments?: Appointment[];
      notificationLogs?: NotificationLog[];
    }) => {
      if (payload.clientToken) {
        clientTokenRef.current = payload.clientToken;
      }
      if (payload.sessionExpiresAt !== undefined) {
        setClientSessionExpiresAt(payload.sessionExpiresAt);
      }
      if (payload.client !== undefined) {
        setClientUser(payload.client);
      }
      if (payload.appointments !== undefined) {
        setClientAppointments(payload.appointments);
      }
      if (payload.notificationLogs !== undefined) {
        setClientNotifications(payload.notificationLogs);
      }
    },
    [],
  );

  const getClientAuthHeader = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
    if (clientTokenRef.current) {
      headers['x-client-token'] = clientTokenRef.current;
    }
    return headers;
  }, []);

  const refreshClientPortalData = useCallback(async () => {
    const res = await fetch('/api/client/portal-data', {
      credentials: 'same-origin',
      headers: getClientAuthHeader(),
    });
    if (res.status === 401) {
      clientTokenRef.current = null;
      setClientUser(null);
      setClientSessionExpiresAt(null);
      setClientAppointments([]);
      setClientNotifications([]);
      return;
    }
    if (!res.ok) return;
    const data = (await res.json()) as {
      client: ClientSessionProfile;
      appointments: Appointment[];
      notificationLogs: NotificationLog[];
    };
    setClientUser(data.client);
    setClientAppointments(data.appointments ?? []);
    setClientNotifications(data.notificationLogs ?? []);
  }, [getClientAuthHeader]);

  const signInWithCredentials = async (
    email: string,
    password: string,
  ): Promise<{ ok: boolean; accountType?: 'staff' | 'client'; error?: string }> => {
    setAuthError(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        accountType?: 'staff' | 'client';
        token?: string;
        clientToken?: string;
        sessionExpiresAt?: number;
        user?: SessionUser;
        client?: ClientSessionProfile;
        error?: string;
      };
      if (!res.ok) {
        const msg = data.error || 'Invalid email or password.';
        setAuthError(msg);
        return { ok: false, error: msg };
      }

      if (data.accountType === 'client' && data.clientToken && data.client) {
        staffTokenRef.current = null;
        setUser(null);
        setSessionExpiresAt(null);
        clientTokenRef.current = data.clientToken;
        setClientUser(data.client);
        setClientSessionExpiresAt(data.sessionExpiresAt ?? null);
        await refreshClientPortalData();
        return { ok: true, accountType: 'client' };
      }

      if (!data.token || !data.user) {
        const msg = data.error || 'Invalid email or password.';
        setAuthError(msg);
        return { ok: false, error: msg };
      }

      clientTokenRef.current = null;
      setClientUser(null);
      setClientSessionExpiresAt(null);
      setClientAppointments([]);
      setClientNotifications([]);
      staffTokenRef.current = data.token;
      setUser(data.user);
      setSessionExpiresAt(data.sessionExpiresAt ?? null);
      await loadStudioData(data.user);
      return { ok: true, accountType: 'staff' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to sign in.';
      setAuthError(msg);
      return { ok: false, error: msg };
    }
  };

  const changeOwnPassword = async (currentPassword: string, newPassword: string) => {
    const res = await apiFetch<{ ok: boolean; token: string; sessionExpiresAt: number }>(
      '/api/auth/change-password',
      {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      },
    );
    staffTokenRef.current = res.token;
    setSessionExpiresAt(res.sessionExpiresAt);
    pushToast('Password updated', 'All previous sessions were invalidated for security.', 'success');
  };

  const signOutUser = async () => {
    const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
    if (staffTokenRef.current) {
      headers.Authorization = `Bearer ${staffTokenRef.current}`;
    }
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
    }).catch(() => {});
    resetSessionState();
    setAuthError(null);
  };

  const signUpClientAccount = async (input: {
    fullName: string;
    email: string;
    phone: string;
    password: string;
  }): Promise<{ ok: boolean; error?: string; client?: ClientSessionProfile }> => {
    try {
      const res = await fetch('/api/client/signup', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify(input),
      });
      const data = (await res.json().catch(() => ({}))) as {
        clientToken?: string;
        sessionExpiresAt?: number;
        client?: ClientSessionProfile;
        appointments?: Appointment[];
        notificationLogs?: NotificationLog[];
        error?: string;
      };
      if (!res.ok || !data.client) {
        return { ok: false, error: data.error || 'Unable to create client account.' };
      }
      applyClientPortalPayload(data);
      return { ok: true, client: data.client };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to create client account.',
      };
    }
  };

  const signOutClient = async () => {
    await fetch('/api/client/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: getClientAuthHeader(),
    }).catch(() => {});
    clientTokenRef.current = null;
    setClientUser(null);
    setClientSessionExpiresAt(null);
    setClientAppointments([]);
    setClientNotifications([]);
    setAuthError(null);
  };

  const cancelClientAppointment = async (appointmentId: string) => {
    const res = await fetch(`/api/client/appointments/${encodeURIComponent(appointmentId)}/cancel`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: getClientAuthHeader(),
    });
    const data = (await res.json().catch(() => ({}))) as {
      client?: ClientSessionProfile;
      appointments?: Appointment[];
      notificationLogs?: NotificationLog[];
      error?: string;
    };
    if (!res.ok) {
      throw new Error(data.error || 'Unable to cancel booking.');
    }
    applyClientPortalPayload(data);
    pushToast('Booking cancelled', 'Your booking history has been updated.', 'info');
  };

  const hasPermission = useCallback(
    (key: PermissionKey): boolean => {
      if (!user) return false;
      if (user.isPrimaryAdmin) return true;
      return Boolean(user.permissions?.[key]);
    },
    [user],
  );

  const createAuthorizedUser = async (input: {
    email: string;
    fullName: string;
    password: string;
    role: AuthorizedUserRole;
    permissions: UserPermissions;
    active?: boolean;
  }) => {
    await apiFetch('/api/users', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    await refreshUsersList();
    pushToast('User account created', `${input.fullName} (${input.email})`, 'success');
  };

  const updateAuthorizedUser = async (
    userUid: string,
    updates: {
      fullName?: string;
      role?: AuthorizedUserRole;
      permissions?: UserPermissions;
      active?: boolean;
      password?: string;
    },
  ) => {
    const res = await apiFetch<{ user: AuthorizedUser }>(`/api/users/${encodeURIComponent(userUid)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    await refreshUsersList();
    if (user && user.uid === userUid) {
      setUser({
        ...user,
        fullName: res.user.fullName,
        displayName: res.user.fullName,
        role: res.user.role,
        permissions: res.user.permissions,
      });
    }
    pushToast(
      updates.password ? 'Password updated' : 'Permissions updated',
      res.user.fullName,
      'success',
    );
  };

  const toggleAuthorizedUserActive = async (userUid: string, active: boolean) => {
    await updateAuthorizedUser(userUid, { active });
  };

  const deleteAuthorizedUser = async (userUid: string) => {
    await apiFetch(`/api/users/${encodeURIComponent(userUid)}`, {
      method: 'DELETE',
    });
    await refreshUsersList();
    pushToast('User removed', 'Access revoked immediately', 'info');
  };

  const clearNonAdminUsers = async (): Promise<number> => {
    const res = await apiFetch<{ deletedCount: number }>('/api/users', {
      method: 'DELETE',
    });
    await refreshUsersList();
    pushToast('Staff users cleared', `${res.deletedCount} non-admin account(s) removed`, 'info');
    return res.deletedCount;
  };

  const createAppointment = async (input: CreateAppointmentInput): Promise<string> => {
    const res = await apiFetch<{ appointmentId: string }>('/api/appointments', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    await refreshBootstrap();
    pushToast('Appointment scheduled', `${input.clientName} · ${input.date} at ${input.startTime}`, 'success');
    return res.appointmentId;
  };

  const updateAppointmentStatus = async (appointmentId: string, status: AppointmentStatus) => {
    try {
      await apiFetch(`/api/appointments/${encodeURIComponent(appointmentId)}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      await refreshBootstrap();
      pushToast('Booking status updated', status.replace('_', ' '), 'info');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to update booking status.';
      await refreshBootstrap();
      pushToast('Could not update booking status', msg, 'error');
    }
  };

  const rescheduleAppointment = async (
    appointmentId: string,
    updates: {
      serviceId?: string;
      staffId: string;
      staffName: string;
      roomName: string;
      date: string;
      startTime: string;
      notes: string;
    },
  ) => {
    await apiFetch(`/api/appointments/${encodeURIComponent(appointmentId)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    await refreshBootstrap();
    pushToast(
      'Appointment updated',
      `${updates.staffName} · ${updates.date} at ${updates.startTime}`,
      'success',
    );
  };

  const toggleStaffDuty = async (staffId: string, onDuty: boolean) => {
    await apiFetch(`/api/staff/${encodeURIComponent(staffId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ onDuty }),
    });
    await refreshBootstrap();
    pushToast(onDuty ? 'Therapist marked on duty' : 'Therapist marked off duty', undefined, 'info');
  };

  const updateStaffSchedule = async (
    staffId: string,
    updates: {
      workDays: string[];
      shiftStart: string;
      shiftEnd: string;
      breakStart: string;
      breakEnd: string;
      assignedRoomId?: string;
      assignedRoom: string;
      onDuty: boolean;
    },
  ) => {
    await apiFetch(`/api/staff/${encodeURIComponent(staffId)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    await refreshBootstrap();
    pushToast('Roster schedule saved', `${updates.shiftStart}–${updates.shiftEnd}`, 'success');
  };

  const updateStaffProfile = async (
    staffId: string,
    updates: {
      name: string;
      role: string;
      specialty: string;
      bio: string;
      avatarUrl: string;
    },
  ) => {
    await apiFetch(`/api/staff/${encodeURIComponent(staffId)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    await refreshBootstrap();
    pushToast('Staff profile updated', updates.name, 'success');
  };

  const createStaffMember = async (input: CreateStaffInput) => {
    await apiFetch('/api/staff', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    await refreshBootstrap();
    pushToast('Therapist added', input.name, 'success');
  };

  const createRoom = async (input: { name: string; roomType: string; notes: string }): Promise<SpaRoom> => {
    const res = await apiFetch<{ room: SpaRoom }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    await refreshBootstrap();
    pushToast('Room created', res.room.name, 'success');
    return res.room;
  };

  const updateRoom = async (
    roomId: string,
    updates: { name?: string; roomType?: string; active?: boolean; notes?: string },
  ) => {
    await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    await refreshBootstrap();
    pushToast('Room updated', updates.name ?? undefined, 'success');
  };

  const deleteRoom = async (roomId: string) => {
    await apiFetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'DELETE',
    });
    await refreshBootstrap();
    pushToast('Room removed', undefined, 'info');
  };

  const createMembershipTier = async (input: CreateTierInput) => {
    await apiFetch('/api/membership-tiers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    await refreshBootstrap();
    pushToast('Membership tier created', input.name, 'success');
  };

  const updateMembershipTier = async (
    tierId: string,
    updates: Partial<CreateTierInput> & { active?: boolean },
  ) => {
    await apiFetch(`/api/membership-tiers/${encodeURIComponent(tierId)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    await refreshBootstrap();
    pushToast('Membership tier updated', updates.name ?? undefined, 'success');
  };

  const deleteMembershipTier = async (tierId: string) => {
    await apiFetch(`/api/membership-tiers/${encodeURIComponent(tierId)}`, {
      method: 'DELETE',
    });
    await refreshBootstrap();
    pushToast('Membership tier deleted', 'Existing client credits remain intact', 'info');
  };

  const createClient = async (input: CreateClientInput): Promise<string> => {
    const res = await apiFetch<{ clientId: string }>('/api/clients', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    await refreshBootstrap();
    pushToast('Client added', input.fullName, 'success');
    return res.clientId;
  };

  const assignClientMembership = async (clientId: string, tierId: string) => {
    await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/membership`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'assign', tierId }),
    });
    await refreshBootstrap();
    pushToast('Membership plan updated', undefined, 'success');
  };

  const updateClientMembershipStatus = async (clientId: string, status: MembershipStatus) => {
    await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/membership`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'status', status }),
    });
    await refreshBootstrap();
    pushToast('Membership status updated', status, 'info');
  };

  const adjustClientCredits = async (clientId: string, delta: number) => {
    await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/membership`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'credits', delta }),
    });
    await refreshBootstrap();
    pushToast('Credits updated', '1 credit = $1 · No expiration', 'info');
  };

  const setClientCredits = async (clientId: string, exactCredits: number) => {
    await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/membership`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'credits', exactCredits }),
    });
    await refreshBootstrap();
    pushToast('Credit balance saved', `${Math.max(0, Math.floor(exactCredits))} credits ($${Math.max(0, Math.floor(exactCredits))})`, 'success');
  };

  const deductClientCredits = async (
    clientId: string,
    input: {
      creditsToDeduct: number;
      category: 'Massage' | 'Order Item' | 'Service';
      description: string;
      date?: string;
    },
  ) => {
    await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/membership`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'deduct', ...input }),
    });
    await refreshBootstrap();
    pushToast(
      'Credits deducted',
      `${input.creditsToDeduct} credits ($${input.creditsToDeduct}) · ${input.description}`,
      'info',
    );
  };

  const updateClientPortalPassword = async (clientId: string, password: string, email?: string) => {
    await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/membership`, {
      method: 'PATCH',
      body: JSON.stringify({
        action: 'password',
        password,
        ...(email !== undefined ? { email } : {}),
      }),
    });
    if (email !== undefined) {
      await refreshBootstrap();
    }
    pushToast(
      'Client password reset',
      'Client can now sign in with their email and new password',
      'success',
    );
  };

  const renewClientMembership = async (clientId: string, nextRenewalDate: string) => {
    await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/membership`, {
      method: 'PATCH',
      body: JSON.stringify({ action: 'renew', nextRenewalDate }),
    });
    await refreshBootstrap();
    pushToast('Next renewal updated', `Next renewal date set to ${nextRenewalDate}`, 'success');
  };

  const toggleNotificationRule = async (ruleId: string, enabled: boolean) => {
    await apiFetch(`/api/notification-rules/${encodeURIComponent(ruleId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
    await refreshBootstrap();
    pushToast(enabled ? 'Automation enabled' : 'Automation paused', undefined, 'info');
  };

  const updateNotificationRule = async (
    ruleId: string,
    updates: {
      channel: NotificationRule['channel'];
      timingLabel: string;
      enabled: boolean;
      subjectTemplate: string;
      bodyTemplate: string;
    },
  ) => {
    await apiFetch(`/api/notification-rules/${encodeURIComponent(ruleId)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    await refreshBootstrap();
    pushToast('Notification template saved', undefined, 'success');
  };

  const dispatchScheduledNotification = async (logId: string) => {
    try {
      const res = await apiFetch<{ smtpDelivered?: boolean }>(
        `/api/notifications/dispatch/${encodeURIComponent(logId)}`,
        {
          method: 'POST',
        },
      );
      await refreshBootstrap();
      pushToast(
        res.smtpDelivered ? 'Email sent via smtp.gmail.com' : 'Reminder dispatched',
        undefined,
        'success',
      );
    } catch (err) {
      await refreshBootstrap();
      const msg = err instanceof Error ? err.message : 'Unable to send notification';
      pushToast('Notification delivery failed', msg, 'error');
      throw err;
    }
  };

  const dispatchAllPendingNotifications = async (): Promise<number> => {
    const res = await apiFetch<{
      count: number;
      failedCount?: number;
      smtpSentCount?: number;
    }>('/api/notifications/dispatch-all', {
      method: 'POST',
    });
    await refreshBootstrap();
    if (res.count > 0) {
      const detail =
        res.smtpSentCount && res.smtpSentCount > 0
          ? `${res.smtpSentCount} sent via smtp.gmail.com${res.failedCount ? `, ${res.failedCount} failed` : ''}`
          : `${res.count} queued client reminders dispatched`;
      pushToast('Batch reminders sent', detail, 'success');
    } else if (res.failedCount && res.failedCount > 0) {
      pushToast(
        'Batch email delivery failed',
        `${res.failedCount} reminder(s) failed via smtp.gmail.com`,
        'error',
      );
    }
    return res.count;
  };

  const sendManualNotification = async (params: {
    clientId: string;
    channel: NotificationChannel;
    subject: string;
    messageBody: string;
    appointmentId?: string;
  }) => {
    try {
      const res = await apiFetch<{ smtpDelivered?: boolean }>(
        '/api/notifications/manual',
        {
          method: 'POST',
          body: JSON.stringify(params),
        },
      );
      await refreshBootstrap();
      pushToast(
        res.smtpDelivered ? 'Email sent via smtp.gmail.com' : 'Client alert sent',
        `${params.channel} dispatched`,
        'success',
      );
    } catch (err) {
      await refreshBootstrap();
      const msg = err instanceof Error ? err.message : 'Unable to send notification';
      pushToast('Email delivery failed', msg, 'error');
      throw err;
    }
  };

  const getSmtpStatus = async (): Promise<SmtpStatus> => {
    return apiFetch<SmtpStatus>('/api/notifications/smtp');
  };

  const saveSmtpSettings = async (params: {
    enabled: boolean;
    port: number;
    smtpUser: string;
    smtpAppPassword?: string;
    fromName: string;
    verify?: boolean;
  }): Promise<SmtpStatus> => {
    const res = await apiFetch<{ ok: boolean; smtp: SmtpStatus }>('/api/notifications/smtp', {
      method: 'PUT',
      body: JSON.stringify(params),
    });
    pushToast(
      'Gmail SMTP saved',
      `${res.smtp.host}:${res.smtp.port} verified for ${res.smtp.smtpUser}`,
      'success',
    );
    return res.smtp;
  };

  const sendTestSmtpEmail = async (to?: string): Promise<SmtpStatus> => {
    const res = await apiFetch<{ ok: boolean; smtp: SmtpStatus }>('/api/notifications/smtp/test', {
      method: 'POST',
      body: JSON.stringify(to ? { to } : {}),
    });
    pushToast(
      'Test email sent',
      `Delivered via ${res.smtp.host} to ${to || res.smtp.smtpUser}`,
      'success',
    );
    return res.smtp;
  };

  const clearSmtpSettings = async (): Promise<SmtpStatus> => {
    const res = await apiFetch<{ ok: boolean; smtp: SmtpStatus }>('/api/notifications/smtp', {
      method: 'DELETE',
    });
    pushToast('SMTP credentials removed', 'Email notifications set to log-only mode.', 'info');
    return res.smtp;
  };

  const createService = async (input: CreateServiceInput) => {
    await apiFetch('/api/services', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    await refreshBootstrap();
    pushToast('Treatment added', input.name, 'success');
  };

  const updateService = async (
    serviceId: string,
    updates: Partial<CreateServiceInput> & { active?: boolean },
  ) => {
    await apiFetch(`/api/services/${encodeURIComponent(serviceId)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    await refreshBootstrap();
    pushToast('Treatment updated', updates.name ?? undefined, 'success');
  };

  const deleteService = async (serviceId: string) => {
    await apiFetch(`/api/services/${encodeURIComponent(serviceId)}`, {
      method: 'DELETE',
    });
    await refreshBootstrap();
    pushToast('Treatment deleted', undefined, 'info');
  };

  const toggleServiceActive = async (serviceId: string, active: boolean) => {
    await apiFetch(`/api/services/${encodeURIComponent(serviceId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ active }),
    });
    await refreshBootstrap();
    pushToast(active ? 'Treatment activated' : 'Treatment archived', undefined, 'info');
  };

  const getSecurityAuditLogs = useCallback(async (): Promise<SecurityAuditLog[]> => {
    const res = await apiFetch<{ logs: SecurityAuditLog[] }>('/api/security/audit-logs');
    return res.logs ?? [];
  }, [apiFetch]);

  const downloadDatabaseBackup = async () => {
    const backup = await apiFetch<Record<string, unknown>>('/api/database/backup');
    const jsonText = JSON.stringify(backup, null, 2);
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const link = document.createElement('a');
    link.href = url;
    link.download = `wellspa-sqlite-backup-${stamp}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    await refreshDatabaseStatus();
    pushToast('Database backup downloaded', 'Saved portable JSON snapshot from SQLite.', 'success');
  };

  const restoreDatabaseBackup = async (backupPayload: unknown): Promise<number> => {
    const res = await apiFetch<{ ok: boolean; restoredCount: number }>('/api/database/restore', {
      method: 'POST',
      body: JSON.stringify(backupPayload),
    });
    await refreshBootstrap();
    await refreshDatabaseStatus();
    pushToast(
      'Database restored',
      `Restored ${res.restoredCount} record(s) into independent SQLite database.`,
      'success',
    );
    return res.restoredCount;
  };

  const clearSimulationData = async () => {
    const res = await apiFetch<{ deletedCount: number }>('/api/studio/clear-simulation', {
      method: 'POST',
    });
    await refreshBootstrap();
    await refreshDatabaseStatus();
    pushToast(
      'Simulation data cleared',
      `${res.deletedCount} sample record(s) removed from SQLite.`,
      'info',
    );
  };

  const isPrimaryAdmin = Boolean(user?.isPrimaryAdmin);
  const isAdmin = Boolean(user && (user.isPrimaryAdmin || user.role === 'admin'));

  return (
    <StudioContext.Provider
      value={{
        user,
        clientUser,
        clientAppointments,
        clientNotifications,
        authReady,
        isPrimaryAdmin,
        isAdmin,
        hasPermission,
        authError,
        clearAuthError,
        sessionExpiresAt,
        authorizedUsers,
        loadingData,
        seeding,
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
        toasts,
        dismissToast,
        pushToast,
        signInWithCredentials,
        changeOwnPassword,
        signOutUser,
        signUpClientAccount,
        signOutClient,
        getClientAuthHeader,
        refreshClientPortalData,
        applyClientPortalPayload,
        cancelClientAppointment,
        createAuthorizedUser,
        updateAuthorizedUser,
        toggleAuthorizedUserActive,
        deleteAuthorizedUser,
        clearNonAdminUsers,
        createAppointment,
        updateAppointmentStatus,
        rescheduleAppointment,
        toggleStaffDuty,
        updateStaffSchedule,
        updateStaffProfile,
        createStaffMember,
        createRoom,
        updateRoom,
        deleteRoom,
        createMembershipTier,
        updateMembershipTier,
        deleteMembershipTier,
        createClient,
        assignClientMembership,
        updateClientMembershipStatus,
        adjustClientCredits,
        setClientCredits,
        deductClientCredits,
        updateClientPortalPassword,
        renewClientMembership,
        toggleNotificationRule,
        updateNotificationRule,
        dispatchScheduledNotification,
        dispatchAllPendingNotifications,
        sendManualNotification,
        getSmtpStatus,
        saveSmtpSettings,
        sendTestSmtpEmail,
        clearSmtpSettings,
        createService,
        updateService,
        deleteService,
        toggleServiceActive,
        databaseStatus,
        refreshDatabaseStatus,
        getSecurityAuditLogs,
        downloadDatabaseBackup,
        restoreDatabaseBackup,
        clearSimulationData,
      }}
    >
      {children}
    </StudioContext.Provider>
  );
}

export function useStudio() {
  const ctx = useContext(StudioContext);
  if (!ctx) throw new Error('useStudio must be used inside StudioProvider');
  return ctx;
}
