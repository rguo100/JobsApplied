import { Firestore, initializeFirestore } from "firebase/firestore";
import { Firestore as LiteFirestore, getFirestore as getLiteFirestore } from "firebase/firestore/lite";
import { app, isFirebaseConfigured } from "./appConfig";

let db: Firestore | null = null;
let profileDb: LiteFirestore | null = null;

try {
  if (app && isFirebaseConfigured()) {
    db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
    profileDb = getLiteFirestore(app);
  }
} catch (err) {
  console.error("[AppliedYet] Firestore initialization failed", err);
}

export { db, profileDb };
