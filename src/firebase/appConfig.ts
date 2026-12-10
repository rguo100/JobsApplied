import { FirebaseApp, getApp, getApps, initializeApp } from "firebase/app";

const metaEnv = typeof import.meta !== "undefined" && import.meta.env
  ? import.meta.env
  : ({} as Record<string, string | undefined>);

// Firebase web configuration is intentionally public client configuration.
// Secrets and service-account credentials are never part of this module.
const firebaseConfig = {
  apiKey: metaEnv.VITE_FIREBASE_API_KEY || "",
  authDomain: metaEnv.VITE_FIREBASE_AUTH_DOMAIN || "",
  projectId: metaEnv.VITE_FIREBASE_PROJECT_ID || "",
  storageBucket: metaEnv.VITE_FIREBASE_STORAGE_BUCKET || "",
  messagingSenderId: metaEnv.VITE_FIREBASE_MESSAGING_SENDER_ID || "",
  appId: metaEnv.VITE_FIREBASE_APP_ID || "",
};

export function isFirebaseConfigured(): boolean {
  return Boolean(
    firebaseConfig.apiKey
    && firebaseConfig.projectId
    && firebaseConfig.apiKey !== "your_api_key_here"
    && firebaseConfig.projectId !== "your_project_id"
  );
}

let app: FirebaseApp | null = null;

try {
  if (isFirebaseConfigured()) {
    app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
  }
} catch (err) {
  console.error("[AppliedYet] Firebase app initialization failed", err);
}

export { app };
