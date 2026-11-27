import { getApps, initializeApp } from 'firebase/app';
import { getAnalytics, isSupported, type Analytics } from 'firebase/analytics';
import {
  GoogleAuthProvider,
  browserLocalPersistence,
  browserSessionPersistence,
  getAuth,
  indexedDBLocalPersistence,
  setPersistence,
} from 'firebase/auth';
import {
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  terminate,
  type Firestore,
  type FirestoreSettings,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const appConfig = {
  ...firebaseConfig,
  measurementId: firebaseConfig.measurementId || 'G-Q9RNF9V7K6',
};

const app = getApps().find((a) => a.name === '[DEFAULT]') ?? initializeApp(appConfig);

export let analytics: Analytics | null = null;
if (typeof window !== 'undefined') {
  void isSupported()
    .then((supported) => {
      if (supported) {
        analytics = getAnalytics(app);
      }
    })
    .catch(() => {
      // Analytics is optional in restricted environments
    });
}

const FIRESTORE_SETTINGS: FirestoreSettings = {
  localCache: memoryLocalCache(),
  experimentalForceLongPolling: true,
};

function createFirestoreInstance(): Firestore {
  const dbId = firebaseConfig.firestoreDatabaseId;
  try {
    return initializeFirestore(app, FIRESTORE_SETTINGS, dbId);
  } catch {
    return getFirestore(app, dbId);
  }
}

let currentDb: Firestore = createFirestoreInstance();
let resetDbPromise: Promise<Firestore> | null = null;

export function getDb(): Firestore {
  return currentDb;
}

// Keep `db` getter-style export name for compatibility where imported directly,
// while internal callers use `getDb()` to always reference the active instance.
export const db: Firestore = currentDb;

export const auth = getAuth(app);

void setPersistence(auth, browserLocalPersistence).catch(() =>
  setPersistence(auth, indexedDBLocalPersistence).catch(() =>
    setPersistence(auth, browserSessionPersistence).catch(() => {}),
  ),
);

export function isFirestoreInternalAssertionError(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? `${error.message} ${error.stack ?? ''}`
      : typeof error === 'string'
        ? error
        : String(error ?? '');
  return (
    msg.includes('INTERNAL ASSERTION FAILED') ||
    msg.includes('Unexpected state') ||
    msg.includes('ID: b815') ||
    msg.includes('ID: ca9') ||
    msg.includes('Target ID already exists') ||
    msg.includes('The client has already been terminated')
  );
}

export async function resetFirestoreClient(): Promise<Firestore> {
  if (resetDbPromise) return resetDbPromise;
  resetDbPromise = (async () => {
    const previous = currentDb;
    try {
      await terminate(previous);
    } catch {
      // Ignore termination errors if the instance already failed or terminated
    }
    currentDb = createFirestoreInstance();
    return currentDb;
  })().finally(() => {
    resetDbPromise = null;
  });
  return resetDbPromise;
}

export async function ensureFirestoreNetworkOnline(): Promise<void> {
  try {
    await enableNetwork(getDb());
  } catch (err) {
    if (isFirestoreInternalAssertionError(err)) {
      await resetFirestoreClient();
    }
  }
}

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function getSecondaryAuth() {
  const secondaryApp =
    getApps().find((a) => a.name === 'AdminUserCreator') ??
    initializeApp(firebaseConfig, 'AdminUserCreator');
  return getAuth(secondaryApp);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(getDb(), 'publicCatalog', 'well_spa_main'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    } else if (isFirestoreInternalAssertionError(error)) {
      await resetFirestoreClient();
    }
  }
}

void testConnection();
