import { collection, getDocs } from "firebase/firestore/lite";
import { profileDb } from "../firebase/firestore";
import { ApplicationDocument } from "../types/application";
import { AtsJob, parseAtsJobId } from "../types/ats";
import { detectAtsJob } from "../content/atsDetection";

export type HistoricalAtsClassification = "VERIFIED" | "RECOVERABLE_FROM_METADATA" | "RECOVERABLE_FROM_ATS_URL" | "RECOVERABLE_FROM_ASSOCIATION" | "CONFLICT" | "MALFORMED" | "UNRESOLVED" | "NOT_APPLICABLE";
export interface HistoricalAtsPreviewItem {
  documentId: string; linkedInPostingId?: string; company: string; title: string;
  status: string; appliedAt: unknown; classification: HistoricalAtsClassification;
  proposedAtsJobId?: string; evidence: string[]; reason: string;
}
export interface HistoricalAtsPreview { totalApplications: number; historicalLinkedInApplications: number; atsAssociationDocuments: number; counts: Record<HistoricalAtsClassification, number>; recoverableCount: number; unresolvedCount: number; conflictOrMalformedCount: number; items: HistoricalAtsPreviewItem[]; }

const categories: HistoricalAtsClassification[] = ["VERIFIED", "RECOVERABLE_FROM_METADATA", "RECOVERABLE_FROM_ATS_URL", "RECOVERABLE_FROM_ASSOCIATION", "CONFLICT", "MALFORMED", "UNRESOLVED", "NOT_APPLICABLE"];
const emptyCounts = (): Record<HistoricalAtsClassification, number> => Object.fromEntries(categories.map((category) => [category, 0])) as Record<HistoricalAtsClassification, number>;
function validId(value: unknown): string | null { try { return typeof value === "string" ? parseAtsJobId(value).canonicalId : null; } catch { return null; } }
function validUrl(value: unknown): string | null { return typeof value === "string" ? detectAtsJob(value)?.identity.canonicalId || null : null; }

export function classifyHistoricalAtsRecords(applications: ApplicationDocument[], associations: Array<{ documentId: string; data: AtsJob }>): HistoricalAtsPreview {
  const byPosting = new Map<string, Set<string>>();
  for (const { documentId, data } of associations) {
    const canonical = validId(data.atsJobId);
    if (!canonical || encodeURIComponent(canonical) !== documentId || !Array.isArray(data.linkedInPostingIds)) continue;
    for (const posting of data.linkedInPostingIds) byPosting.set(posting, new Set([...(byPosting.get(posting) || []), canonical]));
  }
  const counts = emptyCounts();
  const items = applications.map((app) => {
    if (app.source !== "linkedin" || !app.externalJobId) return { documentId: app.documentId, company: app.company, title: app.title, status: app.status, appliedAt: app.appliedAt, classification: "NOT_APPLICABLE" as const, evidence: [], reason: "Outside LinkedIn historical backfill scope." };
    const metadata = validId(app.atsJobId); const url = validUrl(app.atsUrl); const associated = [...(byPosting.get(app.externalJobId) || [])];
    const evidence = [metadata && "atsJobId", url && "atsUrl", associated.length && "atsJobs"].filter(Boolean) as string[];
    const all = new Set([metadata, url, ...associated].filter(Boolean) as string[]);
    let classification: HistoricalAtsClassification; let reason: string; let proposedAtsJobId: string | undefined;
    if (all.size > 1) { classification = "CONFLICT"; reason = "Reliable evidence identifies multiple canonical ATS jobs."; }
    else if ((app.atsJobId && !metadata) || (app.atsUrl && !url) || (app.atsProvider && (!metadata || app.atsProvider !== parseAtsJobId(metadata).provider))) { classification = "MALFORMED"; reason = "Stored ATS metadata is unsupported or invalid."; }
    else if (metadata && associated.includes(metadata)) { classification = "VERIFIED"; proposedAtsJobId = metadata; reason = "Canonical metadata and posting association agree."; }
    else if (metadata) { classification = "RECOVERABLE_FROM_METADATA"; proposedAtsJobId = metadata; reason = "Valid canonical metadata needs association verification."; }
    else if (url) { classification = "RECOVERABLE_FROM_ATS_URL"; proposedAtsJobId = url; reason = "Stored ATS URL passes strict supported-provider validation."; }
    else if (associated.length === 1) { classification = "RECOVERABLE_FROM_ASSOCIATION"; proposedAtsJobId = associated[0]; reason = "Exact LinkedIn posting appears in a verified ATS association."; }
    else { classification = "UNRESOLVED"; reason = "No reliable persisted ATS evidence."; }
    return { documentId: app.documentId, linkedInPostingId: app.externalJobId, company: app.company, title: app.title, status: app.status, appliedAt: app.appliedAt, classification, proposedAtsJobId, evidence, reason };
  });
  items.forEach((item) => counts[item.classification]++);
  return { totalApplications: applications.length, historicalLinkedInApplications: items.filter((item) => item.classification !== "NOT_APPLICABLE").length, atsAssociationDocuments: associations.length, counts, recoverableCount: counts.RECOVERABLE_FROM_METADATA + counts.RECOVERABLE_FROM_ATS_URL + counts.RECOVERABLE_FROM_ASSOCIATION, unresolvedCount: counts.UNRESOLVED, conflictOrMalformedCount: counts.CONFLICT + counts.MALFORMED, items };
}

/** One-time Lite reads only; this module contains no mutation operations. */
export async function previewHistoricalAtsBackfill(uid: string): Promise<HistoricalAtsPreview> {
  if (!profileDb || !uid) throw new Error("Firestore is unavailable.");
  const [applicationSnapshots, associationSnapshots] = await Promise.all([getDocs(collection(profileDb, "users", uid, "applications")), getDocs(collection(profileDb, "users", uid, "atsJobs"))]);
  return classifyHistoricalAtsRecords(
    applicationSnapshots.docs.map((snapshot) => ({ ...(snapshot.data() as ApplicationDocument), documentId: snapshot.id })),
    associationSnapshots.docs.map((snapshot) => ({ documentId: snapshot.id, data: snapshot.data() as AtsJob })),
  );
}
