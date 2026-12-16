import type { Application } from "../types/application";

/** The popup tracks Firestore document existence; status is workflow metadata only. */
export function isPopupApplicationTracked(
  application: Application | null,
  canonicalInherited = false,
  resolvedStatus?: Application["status"],
): boolean {
  return application !== null || (canonicalInherited && Boolean(resolvedStatus));
}
