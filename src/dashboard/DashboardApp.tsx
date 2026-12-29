import React, { useState, useEffect, useCallback, useMemo } from "react";
import { useWebAuth } from "../context/WebAuthContext";
import { Header } from "./Header";
import { SummaryCards } from "./SummaryCards";
import { ConversionAnalytics } from "./ConversionAnalytics";
import { AnalyticsDashboard } from "./AnalyticsDashboard";
import { FilterBar } from "./FilterBar";
import { ApplicationTable } from "./ApplicationTable";
import { DeleteConfirmModal } from "./DeleteConfirmModal";
import { EmptyState } from "./EmptyState";
import { ApplicationDocument, ApplicationStatus } from "../types/application";
import {
  subscribeToUserApplications,
  updateApplicationStatusByDocumentId,
  deleteApplicationByDocumentId,
} from "../services/applicationService";
import { Briefcase, Loader2, AlertCircle } from "lucide-react";
import {
  createApplicationSubscriptionSession,
  DashboardDataState,
  deletePendingApplicationForUid,
  getDashboardDataForUid,
  getPendingDeleteForUid,
  PendingDelete,
} from "./dashboardLifecycle";
import {
  ApplicationDateFilter,
  applicationsMissingCanonicalIdentity,
  SortOption,
  calculateSummaryCounts,
  deduplicateVerifiedAtsApplications,
  extractUniqueCompanies,
  filterAndSortApplications,
  sanitizeDashboardErrorMessage,
} from "./utils/dashboardFilter";
import { HistoricalAtsPreview, HistoricalAtsClassification, previewHistoricalAtsBackfill } from "../services/historicalAtsBackfillPreview";
import { HISTORICAL_ATS_PROBE_MAX_ITEMS, type HistoricalAtsProbeRequest, type HistoricalAtsProbeRun } from "../background/historicalAtsBackfillProbe";
import { getFilteredApplicationConversionAnalytics } from "./utils/conversionAnalytics";

const SHOW_BACKFILL_PREVIEW = import.meta.env.DEV;
const SHOW_BACKFILL_POC = __APPLIEDYET_HISTORICAL_POC__ && typeof chrome !== "undefined" && location.pathname.endsWith("backfill-poc.html");

export const DashboardApp: React.FC = () => {
  const {
    user,
    loading: authLoading,
    error: authError,
    signInWithGoogle,
    signOutUser,
    isConfigured,
  } = useWebAuth();

  const [dashboardData, setDashboardData] = useState<DashboardDataState>({
    ownerUid: null,
    applications: [],
    loading: false,
    error: null,
  });
  const [isSigningIn, setIsSigningIn] = useState<boolean>(false);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [retryCounter, setRetryCounter] = useState<number>(0);
  const [backfillPreview, setBackfillPreview] = useState<HistoricalAtsPreview | null>(null);
  const [backfillLoading, setBackfillLoading] = useState(false);
  const [backfillError, setBackfillError] = useState<string | null>(null);
  const [backfillFilter, setBackfillFilter] = useState<HistoricalAtsClassification | "all">("all");
  const [probeSelection, setProbeSelection] = useState<string[]>([]);
  const [probeRun, setProbeRun] = useState<HistoricalAtsProbeRun | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [processedProbeDocumentIds, setProcessedProbeDocumentIds] = useState<string[]>([]);
  const [backfillPersistenceLoading, setBackfillPersistenceLoading] = useState(false);
  const [backfillPersistenceError, setBackfillPersistenceError] = useState<string | null>(null);
  const [backfillPersistenceResults, setBackfillPersistenceResults] = useState<Array<{ documentId: string; outcome: string }>>([]);

  // Day 6 Search, Filter, and Sort states
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<ApplicationStatus | "all">("all");
  const [companyFilter, setCompanyFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<SortOption>("newest");
  const [dateFilter, setDateFilter] = useState<ApplicationDateFilter>({ preset: "all_time", from: "", to: "" });
  const [activeView, setActiveView] = useState<"applications" | "analytics">("applications");

  const currentUid = user?.uid ?? null;
  const visibleDashboardData = getDashboardDataForUid(dashboardData, currentUid);
  const applications = useMemo(
    () => deduplicateVerifiedAtsApplications(visibleDashboardData.applications),
    [visibleDashboardData.applications]
  );
  const dataLoading = visibleDashboardData.loading;
  const syncError = visibleDashboardData.error;
  const visiblePendingDelete = getPendingDeleteForUid(pendingDelete, currentUid);

  // Summary counts across ALL user applications (never altered by search/filter)
  const summaryCounts = useMemo(() => {
    return calculateSummaryCounts(applications);
  }, [applications]);

  const conversionAnalytics = useMemo(() => getFilteredApplicationConversionAnalytics(applications, {
    searchQuery,
    companyFilter,
    dateFilter,
  }), [applications, searchQuery, companyFilter, dateFilter]);

  // Unique companies dynamically extracted and sorted alphabetically
  const uniqueCompanies = useMemo(() => {
    return extractUniqueCompanies(applications);
  }, [applications]);

  // Filtered & sorted application list for display
  const filteredApplications = useMemo(() => {
    return filterAndSortApplications(applications, {
      searchQuery,
      statusFilter,
      companyFilter,
      sortBy,
      dateFilter,
    });
  }, [applications, searchQuery, statusFilter, companyFilter, sortBy, dateFilter]);

  const missingCanonicalMetadata = useMemo(() => applicationsMissingCanonicalIdentity(applications), [applications]);

  const handleClearFilters = useCallback(() => {
    setSearchQuery("");
    setStatusFilter("all");
    setCompanyFilter("all");
    setSortBy("newest");
    setDateFilter({ preset: "all_time", from: "", to: "" });
  }, []);

  const handleRetry = useCallback(() => {
    setDashboardData((current) => ({
      ...getDashboardDataForUid(current, currentUid),
      loading: currentUid !== null,
      error: null,
    }));
    setRetryCounter((c) => c + 1);
  }, [currentUid]);

  useEffect(() => {
    setPendingDelete(null);
  }, [currentUid]);

  // Real-time Firestore subscription to users/{uid}/applications
  useEffect(() => {
    if (!user) {
      setDashboardData({ ownerUid: null, applications: [], loading: false, error: null });
      return;
    }

    const subscribedUid = user.uid;
    setDashboardData({
      ownerUid: subscribedUid,
      applications: [],
      loading: true,
      error: null,
    });

    const session = createApplicationSubscriptionSession(
      subscribedUid,
      subscribeToUserApplications,
      (fetchedApps) => {
        setDashboardData({
          ownerUid: subscribedUid,
          applications: fetchedApps,
          loading: false,
          error: null,
        });
      },
      (err) => {
        // Sanitize raw Firebase error to a user-friendly message
        const friendlyMessage = sanitizeDashboardErrorMessage(err);
        setDashboardData({
          ownerUid: subscribedUid,
          applications: [],
          loading: false,
          error: friendlyMessage,
        });
      }
    );

    return () => {
      session.dispose();
    };
  }, [currentUid, retryCounter]);

  const handleStatusChange = async (app: ApplicationDocument, newStatus: ApplicationStatus) => {
    if (!user) return;
    try {
      await updateApplicationStatusByDocumentId(user.uid, app.documentId, newStatus);
    } catch (err: any) {
      console.error("[AppliedYet Dashboard] Status update error:", err);
      alert(sanitizeDashboardErrorMessage(err));
    }
  };

  const handleDeleteConfirm = async (_app: ApplicationDocument) => {
    if (!user) {
      setPendingDelete(null);
      return;
    }
    try {
      const deleted = await deletePendingApplicationForUid(
        pendingDelete,
        currentUid,
        deleteApplicationByDocumentId
      );
      if (!deleted) {
        setPendingDelete(null);
        return;
      }
      setPendingDelete(null);
    } catch (err: any) {
      console.error("[AppliedYet Dashboard] Delete error:", err);
      alert(sanitizeDashboardErrorMessage(err));
    }
  };

  const handleGoogleSignIn = async () => {
    try {
      setIsSigningIn(true);
      await signInWithGoogle();
    } catch (err) {
      // Handled in context error state
    } finally {
      setIsSigningIn(false);
    }
  };
  const runBackfillPreview = async () => {
    if (!user || backfillLoading) return;
    setBackfillLoading(true); setBackfillError(null);
    try { setBackfillPreview(await previewHistoricalAtsBackfill(user.uid)); }
    catch (error) { setBackfillError(error instanceof Error ? error.message : "Preview failed."); }
    finally { setBackfillLoading(false); }
  };
  const probeMessage = <T,>(message: object): Promise<T> => new Promise((resolve, reject) => {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return reject(new Error("Open the extension's backfill-poc.html page in a development build."));
    chrome.runtime.sendMessage(message, (response: T) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message)); else resolve(response);
    });
  });
  const selectedProbeItems = useMemo<HistoricalAtsProbeRequest[]>(() => (backfillPreview?.items || [])
    .filter((item) => item.classification === "UNRESOLVED" && item.linkedInPostingId && probeSelection.includes(item.documentId))
    .map((item) => ({ documentId: item.documentId, linkedInPostingId: item.linkedInPostingId!, company: item.company, title: item.title })), [backfillPreview, probeSelection]);
  const startProbe = async () => {
    if (!selectedProbeItems.length || selectedProbeItems.length > HISTORICAL_ATS_PROBE_MAX_ITEMS) return;
    setProbeError(null);
    try {
      // This click is the only authorization for the isolated runner to
      // resolve the two reviewed recruitment short-link hosts. Denial does
      // not block ordinary, request-free destination discovery.
      if (chrome.permissions?.request) {
        await new Promise<void>((resolve) => chrome.permissions.request({ origins: ["https://grnh.se/*", "https://tnl2.jometer.com/*"] }, () => resolve()));
      }
      const response = await probeMessage<{ success: boolean; run?: HistoricalAtsProbeRun; error?: string }>({ type: "HISTORICAL_ATS_PROBE_START", items: selectedProbeItems });
      if (!response.success || !response.run) throw new Error(response.error || "Could not start the dry run.");
      setProbeRun(response.run);
    } catch (error) { setProbeError(error instanceof Error ? error.message : "Could not start the dry run."); }
  };
  const stopProbe = async () => {
    const response = await probeMessage<{ run?: HistoricalAtsProbeRun | null }>({ type: "HISTORICAL_ATS_PROBE_STOP" });
    setProbeRun(response.run || null);
  };
  const pauseProbe = async () => { const response = await probeMessage<{ run?: HistoricalAtsProbeRun }>({ type: "HISTORICAL_ATS_PROBE_PAUSE" }); if (response.run) setProbeRun(response.run); };
  const resumeProbe = async () => { const response = await probeMessage<{ run?: HistoricalAtsProbeRun; error?: string }>({ type: "HISTORICAL_ATS_PROBE_RESUME" }); if (response.run) setProbeRun(response.run); else setProbeError(response.error || "Could not resume."); };
  const selectNextTen = () => setProbeSelection((backfillPreview?.items || []).filter((item) => item.classification === "UNRESOLVED" && item.linkedInPostingId && !processedProbeDocumentIds.includes(item.documentId)).slice(0, HISTORICAL_ATS_PROBE_MAX_ITEMS).map((item) => item.documentId));
  const copyProbeResults = async () => {
    if (!probeRun) return;
    await navigator.clipboard.writeText(JSON.stringify(probeRun.results.map((result) => ({
      applicationDocumentId: result.documentId, company: result.company || null, title: result.title || null,
      requestedLinkedInPostingId: result.linkedInPostingId, observedLinkedInPostingId: result.observedPostingId || null,
      outcome: result.outcome, proposedCanonicalAtsId: result.proposedAtsJobId || null,
      normalizedCanonicalAtsUrl: result.canonicalUrl || null, destinationSource: result.destinationSource || null,
      unsupportedDestinationHostname: result.unsupportedDestinationHostname || null, unsupportedDestinationPath: result.unsupportedDestinationPath || null,
      unsupportedReason: result.unsupportedReason || null, redirectDiagnostic: result.redirectDiagnostic || null, reason: result.reason, processingDurationMs: result.durationMs ?? null,
    })), null, 2));
  };
  const verifiedProbeResults = useMemo(() => (probeRun?.results || []).filter((result) =>
    result.outcome === "VERIFIED_DESTINATION" && result.observedPostingId === result.linkedInPostingId && result.proposedAtsJobId && result.canonicalUrl && result.destinationSource
  ), [probeRun]);
  const persistVerifiedBackfill = async () => {
    if (!probeRun || !verifiedProbeResults.length || verifiedProbeResults.length > HISTORICAL_ATS_PROBE_MAX_ITEMS || probeIsRunning || backfillPersistenceLoading) return;
    setBackfillPersistenceError(null);
    try {
      const prepared = await probeMessage<{ success: boolean; confirmationId?: string; count?: number; error?: string }>({ type: "HISTORICAL_ATS_BACKFILL_PREPARE", runId: probeRun.runId, documentIds: verifiedProbeResults.map((result) => result.documentId) });
      if (!prepared.success || !prepared.confirmationId || prepared.count !== verifiedProbeResults.length) throw new Error(prepared.error || "The reviewed discovery evidence could not be prepared for persistence.");
      const confirmed = window.confirm(`Apply verified ATS backfill for ${prepared.count} historical application${prepared.count === 1 ? "" : "s"}? Existing application statuses, applied dates, and original documents will be preserved.`);
      if (!confirmed) return;
      setBackfillPersistenceLoading(true);
      const response = await probeMessage<{ success: boolean; results?: Array<{ documentId: string; outcome: string }>; error?: string }>({ type: "HISTORICAL_ATS_BACKFILL_CONFIRM", runId: probeRun.runId, confirmationId: prepared.confirmationId });
      if (!response.success || !response.results) throw new Error(response.error || "The approved backfill did not complete.");
      setBackfillPersistenceResults(response.results);
      await runBackfillPreview();
    } catch (error) {
      setBackfillPersistenceError(error instanceof Error ? error.message : "Could not apply verified backfill.");
    } finally {
      setBackfillPersistenceLoading(false);
    }
  };
  const probeLifecycle = probeRun?.lifecycle ?? "IDLE";
  const probeIsRunning = probeLifecycle === "RUNNING" || probeLifecycle === "PAUSING";
  const probeCanStart = !probeIsRunning && probeLifecycle !== "PAUSED" && selectedProbeItems.length > 0 && selectedProbeItems.length <= HISTORICAL_ATS_PROBE_MAX_ITEMS;
  const probeCanPause = probeLifecycle === "RUNNING";
  const probeCanResume = probeLifecycle === "PAUSED";
  const probeCanStop = probeIsRunning || probeLifecycle === "PAUSED";
  const probeProgress = useMemo(() => {
    const results = probeRun?.results || [];
    const verified = results.filter((result) => result.outcome === "VERIFIED_DESTINATION").length;
    const conflicts = results.filter((result) => result.outcome === "AMBIGUOUS_DESTINATION" || result.outcome === "IDENTITY_MISMATCH").length;
    return {
      total: probeRun?.requested.length || 0,
      processed: results.length,
      verified,
      conflicts,
      unresolved: results.length - verified - conflicts,
      remaining: Math.max(0, (probeRun?.requested.length || 0) - results.length),
      current: ["RUNNING", "PAUSING", "PAUSED"].includes(probeLifecycle) ? probeRun?.requested[probeRun.activeIndex] : undefined,
    };
  }, [probeIsRunning, probeRun]);
  useEffect(() => {
    if (!SHOW_BACKFILL_POC) return;
    void probeMessage<{ run?: HistoricalAtsProbeRun | null }>({ type: "HISTORICAL_ATS_PROBE_STATUS" })
      .then((response) => setProbeRun(response.run || null))
      .catch((error) => setProbeError(error instanceof Error ? error.message : "Could not restore the saved discovery run."));
    void probeMessage<{ success: boolean; documentIds?: string[] }>({ type: "HISTORICAL_ATS_PROBE_LEDGER" })
      .then((response) => setProcessedProbeDocumentIds(response.success && Array.isArray(response.documentIds) ? response.documentIds : []))
      .catch(() => setProcessedProbeDocumentIds([]));
  }, []);
  // The background ledger is authoritative for retry eligibility. In
  // particular, a restored completed run may contain UNSUPPORTED_ATS results
  // from an older detector version that are deliberately retryable now.
  useEffect(() => {
    if (!SHOW_BACKFILL_POC || !probeRun) return;
    void probeMessage<{ success: boolean; documentIds?: string[] }>({ type: "HISTORICAL_ATS_PROBE_LEDGER" })
      .then((response) => setProcessedProbeDocumentIds(response.success && Array.isArray(response.documentIds) ? response.documentIds : []))
      .catch(() => undefined);
  }, [probeRun?.runId, probeRun?.results.length]);
  useEffect(() => {
    if (!SHOW_BACKFILL_POC || !probeRun || ["STOPPED", "BLOCKED", "COMPLETED", "PAUSED"].includes(probeRun.lifecycle)) return;
    const timer = window.setInterval(() => {
      void probeMessage<{ run?: HistoricalAtsProbeRun | null }>({ type: "HISTORICAL_ATS_PROBE_STATUS" }).then((response) => setProbeRun(response.run || null)).catch(() => undefined);
    }, 750);
    return () => window.clearInterval(timer);
  }, [probeRun]);

  // 1. Initial Auth Loading State
  if (authLoading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
        <div className="flex flex-col items-center space-y-3">
          <Loader2 className="w-8 h-8 text-violet-600 animate-spin" />
          <p className="text-sm font-medium text-gray-500">
            Loading AppliedYet...
          </p>
        </div>
      </div>
    );
  }

  // 2. Unauthenticated State
  if (!user) {
    return (
      <div className="min-h-screen bg-gray-50 flex flex-col justify-center py-12 sm:px-6 lg:px-8">
        <div className="sm:mx-auto sm:w-full sm:max-w-md">
          {/* Logo */}
          <div className="w-12 h-12 rounded-xl bg-violet-600 flex items-center justify-center text-white mx-auto shadow-md">
            <Briefcase className="w-6 h-6" />
          </div>
          <h2 className="mt-4 text-center text-3xl font-extrabold text-gray-900 tracking-tight">
            AppliedYet
          </h2>
          <p className="mt-2 text-center text-sm text-gray-600">
            Track every job application in one place.
          </p>
        </div>

        <div className="mt-8 sm:mx-auto sm:w-full sm:max-w-md px-4">
          <div className="bg-white py-8 px-6 shadow-sm border border-gray-200 rounded-2xl sm:px-10">
            {!isConfigured && (
              <div className="mb-6 p-4 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs">
                <div className="flex items-start space-x-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                  <div>
                    <span className="font-semibold">Firebase environment variables required:</span>
                    <p className="mt-1">
                      Configure <code className="bg-amber-100 px-1 py-0.5 rounded">VITE_FIREBASE_API_KEY</code> and <code className="bg-amber-100 px-1 py-0.5 rounded">VITE_FIREBASE_PROJECT_ID</code> in your environment.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {authError && (
              <div className="mb-6 p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center space-x-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-500" />
                <span>{authError}</span>
              </div>
            )}

            <button
              type="button"
              disabled={isSigningIn}
              onClick={handleGoogleSignIn}
              className="w-full flex items-center justify-center space-x-3 py-3 px-4 border border-gray-300 rounded-xl shadow-xs bg-white text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-hidden focus:ring-2 focus:ring-violet-500 focus:ring-offset-2 transition disabled:opacity-50 cursor-pointer"
            >
              {/* Google G Logo SVG */}
              <svg className="w-5 h-5" viewBox="0 0 24 24">
                <path
                  fill="#4285F4"
                  d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                />
                <path
                  fill="#34A853"
                  d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                />
                <path
                  fill="#EA4335"
                  d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                />
              </svg>
              <span>{isSigningIn ? "Connecting..." : "Continue with Google"}</span>
            </button>

            <p className="mt-6 text-center text-xs text-gray-400">
              Sign in with the same Google account used in the Chrome Extension.
            </p>
          </div>
        </div>
      </div>
    );
  }

  // 3. Authenticated State
  return (
    <div className="min-h-screen bg-gray-50 flex flex-col">
      <Header user={user} onSignOut={signOutUser} />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <nav aria-label="Dashboard views" className="mb-6 flex gap-2 border-b border-gray-200">
          {(["applications", "analytics"] as const).map((view) => (
            <button
              key={view}
              type="button"
              aria-current={activeView === view ? "page" : undefined}
              onClick={() => setActiveView(view)}
              className={`border-b-2 px-4 py-2.5 text-sm font-semibold capitalize transition ${activeView === view ? "border-violet-600 text-violet-700" : "border-transparent text-gray-500 hover:text-gray-800"}`}
            >{view === "applications" ? "Applications" : "Analytics"}</button>
          ))}
        </nav>

        {activeView === "applications" && <>
          {/* Existing Applications view statistics remain unfiltered. */}
          <SummaryCards counts={summaryCounts} />
          <ConversionAnalytics analytics={conversionAnalytics} />
          {missingCanonicalMetadata.length > 0 && <details className="mt-4 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm">
            <summary className="cursor-pointer font-medium text-slate-700">Missing Canonical Identity ({missingCanonicalMetadata.length})</summary>
            <p className="mt-2 text-xs text-slate-500">Based on the loaded application records. LinkedIn records without ATS metadata may be Easy Apply or may lack verified external destination evidence. No repair is performed here.</p>
            <ul className="mt-2 divide-y divide-slate-100">
              {missingCanonicalMetadata.map((app) => <li key={app.documentId} className="py-2 text-xs text-slate-700">
                <span className="font-medium">{app.company} · {app.title}</span><span className="ml-2 text-slate-500">{app.documentId} · {app.status} · {app.source === "linkedin" ? "LinkedIn identity not recorded" : "Greenhouse canonical metadata not recorded"}</span>
              </li>)}
            </ul>
          </details>}
        </>}

        {activeView === "applications" && (SHOW_BACKFILL_PREVIEW || SHOW_BACKFILL_POC) && <section className="mt-6 rounded-xl border border-violet-200 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between gap-3"><div><h2 className="text-sm font-semibold text-slate-900">Historical ATS Identity Backfill</h2><p className="mt-1 text-xs text-slate-500">Development-only, read-only preview. No records are changed.</p></div><button type="button" disabled={backfillLoading} onClick={runBackfillPreview} className="rounded-lg bg-violet-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{backfillLoading ? "Previewing…" : "Preview Historical ATS Backfill"}</button></div>
          {backfillError && <p className="mt-3 text-xs text-rose-700">{backfillError}</p>}
          {backfillPreview && <div className="mt-4">
            <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              {Object.entries(backfillPreview.counts).map(([kind, count]) => <button key={kind} onClick={() => setBackfillFilter(kind as HistoricalAtsClassification)} className="rounded border border-slate-200 p-2 text-left"><span className="block text-slate-500">{kind}</span><strong>{count}</strong></button>)}
            </div>
            <div className="mt-3 flex items-center gap-3 text-xs"><span>Total: {backfillPreview.totalApplications}</span><span>Recoverable: {backfillPreview.recoverableCount}</span><button onClick={() => setBackfillFilter("all")} className="text-violet-700">Show all</button></div>
            {SHOW_BACKFILL_POC && <div className="mt-4 rounded border border-amber-200 bg-amber-50 p-3 text-xs">
              <p className="font-semibold text-amber-900">Read-only browser-assisted discovery pilot (maximum {HISTORICAL_ATS_PROBE_MAX_ITEMS})</p>
              <p className="mt-1 text-amber-800">Select unresolved LinkedIn records. The dedicated tab remains isolated from AppliedYet widgets, mutation controls, and ATS persistence.</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" disabled={probeIsRunning || probeLifecycle === "PAUSED"} onClick={selectNextTen} className="rounded border border-violet-300 px-3 py-2 font-semibold text-violet-700 disabled:opacity-50">Select Next {HISTORICAL_ATS_PROBE_MAX_ITEMS}</button>
                <button type="button" disabled={!probeCanStart} onClick={() => void startProbe()} className="rounded bg-violet-600 px-3 py-2 font-semibold text-white disabled:opacity-50">Start selected ({selectedProbeItems.length}/{HISTORICAL_ATS_PROBE_MAX_ITEMS})</button>
                <button type="button" disabled={!probeCanPause} onClick={() => void pauseProbe()} className="rounded border border-amber-300 px-3 py-2 font-semibold text-amber-800 disabled:opacity-50">Pause</button>
                <button type="button" disabled={!probeCanResume} onClick={() => void resumeProbe()} className="rounded border border-emerald-300 px-3 py-2 font-semibold text-emerald-800 disabled:opacity-50">Resume</button>
                <button type="button" disabled={!probeCanStop} onClick={() => void stopProbe()} className="rounded border border-rose-300 px-3 py-2 font-semibold text-rose-700 disabled:opacity-50">Stop</button>
                {probeRun?.results.length ? <button type="button" onClick={() => void copyProbeResults()} className="rounded border border-slate-300 px-3 py-2 font-semibold text-slate-700">Copy Results</button> : null}
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-slate-700 sm:grid-cols-4">
                <span>State: <strong>{probeLifecycle}</strong></span><span>Total: {probeProgress.total}</span><span>Processed: {probeProgress.processed}</span><span>Verified: {probeProgress.verified}</span><span>Unresolved: {probeProgress.unresolved}</span><span>Conflicts: {probeProgress.conflicts}</span><span>Remaining: {probeProgress.remaining}</span><span>Current: {probeProgress.current ? `${probeProgress.current.company || "N/A"} · ${probeProgress.current.title || probeProgress.current.linkedInPostingId}` : "N/A"}</span>
              </div>
              {probeError && <p className="mt-2 text-rose-700">{probeError}</p>}
              {probeRun?.results.length ? <div className="mt-3 max-h-64 overflow-auto"><table className="w-full text-left text-xs"><thead><tr><th>Application</th><th>Company / title</th><th>Requested / observed</th><th>Outcome</th><th>ATS evidence</th><th>Source</th><th>Redirect</th><th>Duration</th><th>Reason</th></tr></thead><tbody>{probeRun.results.map((result) => <tr key={result.documentId} className="border-t"><td>{result.documentId}</td><td>{result.company || "N/A"} · {result.title || "N/A"}</td><td>{result.linkedInPostingId} / {result.observedPostingId || "N/A"}</td><td>{result.outcome}</td><td>{result.proposedAtsJobId || "N/A"}<br />{result.canonicalUrl || "N/A"}</td><td>{result.destinationSource || "N/A"}</td><td>{result.redirectDiagnostic || "N/A"}</td><td>{result.durationMs === undefined ? "N/A" : `${result.durationMs} ms`}</td><td>{result.reason}</td></tr>)}</tbody></table></div> : null}
              {verifiedProbeResults.length ? <div className="mt-3 rounded border border-violet-200 bg-violet-50 p-3 text-violet-950"><p>{verifiedProbeResults.length} verified association{verifiedProbeResults.length === 1 ? "" : "s"} from this run are eligible. Statuses, applied dates, and original application documents will be preserved.</p><button type="button" disabled={probeIsRunning || backfillPersistenceLoading} onClick={() => void persistVerifiedBackfill()} className="mt-2 rounded bg-violet-700 px-3 py-2 font-semibold text-white disabled:opacity-50">{backfillPersistenceLoading ? "Applying…" : `Apply Verified Backfill (${verifiedProbeResults.length})`}</button></div> : null}
              {backfillPersistenceError && <p className="mt-2 text-rose-700">{backfillPersistenceError}</p>}
              {backfillPersistenceResults.length ? <p className="mt-2 text-slate-700">Persistence results: {backfillPersistenceResults.map((result) => `${result.documentId}: ${result.outcome}`).join("; ")}</p> : null}
            </div>}
            <div className="mt-3 max-h-80 overflow-auto"><table className="w-full text-left text-xs"><thead><tr className="border-b"><th>{SHOW_BACKFILL_POC ? "Select" : "Document"}</th><th>Document</th><th>Company / title</th><th>Classification</th><th>Proposed ATS ID</th></tr></thead><tbody>{backfillPreview.items.filter((item) => backfillFilter === "all" || item.classification === backfillFilter).map((item) => <tr key={item.documentId} className="border-b"><td className="py-2">{SHOW_BACKFILL_POC && item.classification === "UNRESOLVED" && item.linkedInPostingId ? <input type="checkbox" checked={probeSelection.includes(item.documentId)} disabled={processedProbeDocumentIds.includes(item.documentId) || (!probeSelection.includes(item.documentId) && probeSelection.length >= HISTORICAL_ATS_PROBE_MAX_ITEMS)} onChange={() => setProbeSelection((current) => current.includes(item.documentId) ? current.filter((id) => id !== item.documentId) : [...current, item.documentId])} /> : null}</td><td className="py-2">{item.documentId}</td><td>{item.company} · {item.title}</td><td>{item.classification}</td><td>{item.proposedAtsJobId || "—"}</td></tr>)}</tbody></table></div>
          </div>}
        </section>}

        {/* Content Area */}
        {activeView === "analytics" ? (
          dataLoading ? (
            <div className="rounded-xl border border-gray-200 bg-white p-16 text-center shadow-xs">
              <Loader2 className="mx-auto mb-3 h-6 w-6 animate-spin text-violet-600" />
              <p className="text-sm font-medium text-gray-600">Loading applications...</p>
            </div>
          ) : syncError ? (
            <EmptyState type="error" error={syncError} onRetry={handleRetry} />
          ) : (
            <AnalyticsDashboard applications={applications} />
          )
        ) : dataLoading ? (
          <div className="bg-white rounded-xl border border-gray-200 p-16 text-center shadow-xs">
            <Loader2 className="w-6 h-6 text-violet-600 animate-spin mx-auto mb-3" />
            <p className="text-sm font-medium text-gray-600">
              Loading applications...
            </p>
          </div>
        ) : syncError ? (
          <EmptyState type="error" error={syncError} onRetry={handleRetry} />
        ) : applications.length === 0 ? (
          <EmptyState type="empty_database" />
        ) : (
          <>
            {/* Filter and Search Bar */}
            <FilterBar
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              statusFilter={statusFilter}
              onStatusChange={setStatusFilter}
              companyFilter={companyFilter}
              onCompanyChange={setCompanyFilter}
              dateFilter={dateFilter}
              onDateFilterChange={setDateFilter}
              sortBy={sortBy}
              onSortChange={setSortBy}
              companies={uniqueCompanies}
              totalCount={applications.length}
              filteredCount={filteredApplications.length}
              onClearFilters={handleClearFilters}
            />

            {/* Table or Empty Filter Results */}
            {filteredApplications.length === 0 ? (
              <EmptyState type="empty_filter" onClearFilters={handleClearFilters} />
            ) : (
              <ApplicationTable
                applications={filteredApplications}
                onStatusChange={handleStatusChange}
                onRequestDelete={(app) => setPendingDelete({ uid: user.uid, application: app })}
              />
            )}
          </>
        )}
      </main>

      {/* Confirmation Modal */}
      <DeleteConfirmModal
        application={visiblePendingDelete?.application ?? null}
        isOpen={Boolean(visiblePendingDelete)}
        onCancel={() => setPendingDelete(null)}
        onConfirm={handleDeleteConfirm}
      />
    </div>
  );
};
