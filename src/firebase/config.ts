// MV3 extension pages must use Firebase's extension-specific Auth entry point.
// It initializes Auth with IndexedDB persistence and excludes browser popup/
// redirect dependencies that are incompatible with extension CSP.
import { getAuth, Auth } from "firebase/auth/web-extension";
import { app, isFirebaseConfigured } from "./appConfig";
import { db, profileDb } from "./firestore";

let auth: Auth | null = null;

try {
  if (app && isFirebaseConfigured()) {
    auth = getAuth(app);
    console.info("[AppliedYet Auth] Firebase initialized", {
      projectId: app.options.projectId,
      authDomain: app.options.authDomain,
      authPersistence: "indexedDBLocalPersistence (web-extension default)",
      firestoreTransport: "auto-detect-long-polling",
      profileFirestoreTransport: "firestore-lite-fetch",
    });
  }
} catch (err) {
  console.error("[AppliedYet Auth] Firebase initialization failed", err);
}

export { app, auth, db, profileDb, isFirebaseConfigured };
