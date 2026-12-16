import React, { useEffect, useState } from "react";
import { Job } from "../types/job";
import { Application, ApplicationStatus } from "../types/application";
import {
  Briefcase,
  Building2,
  MapPin,
  Hash,
  CheckCircle2,
  ExternalLink,
  AlertCircle,
  RotateCcw,
  RefreshCw,
} from "lucide-react";
import { Timestamp } from "firebase/firestore";
import { isPopupApplicationTracked } from "./popupApplicationState";
import { getApplicationStatusLabel } from "../utils/applicationStatus";

interface JobCardProps {
  job: Job | null;
  onJobChange?: (job: Job | null) => void;
  loading: boolean;
  isLinkedInPage: boolean;
  onRefresh: () => void;
  // Day 3 Application tracking state
  application: Application | null;
  resolvedStatus?: ApplicationStatus;
  resolvedAppliedAt?: Application["appliedAt"];
  canonicalInherited?: boolean;
  applicationLoading: boolean;
  applicationError: string | null;
  isMutating: boolean;
  canMutate: boolean;
  onMarkApplied: () => Promise<void>;
  onSaveInProgress: () => Promise<void>;
  onUndo: () => Promise<void>;
  onClearError?: () => void;
}

/**
 * Formats a Firestore Timestamp into a human-readable date (e.g., "Sep 23, 2026").
 */
function formatApplicationDate(timestamp: Timestamp | null | undefined): string {
  if (!timestamp) return "Today";
  try {
    const date = typeof timestamp.toDate === "function" ? timestamp.toDate() : new Date();
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return "Today";
  }
}

export const JobCard: React.FC<JobCardProps> = ({
  job,
  onJobChange,
  loading,
  isLinkedInPage,
  onRefresh,
  application,
  resolvedStatus,
  resolvedAppliedAt,
  canonicalInherited = false,
  applicationLoading,
  applicationError,
  isMutating,
  canMutate,
  onMarkApplied,
  onSaveInProgress,
  onUndo,
  onClearError,
}) => {
  const [confirmingUndo, setConfirmingUndo] = useState<boolean>(false);

  useEffect(() => {
    setConfirmingUndo(false);
  }, [job?.source, job?.externalJobId]);

  // If job is loading from tab
  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-10 px-4 text-center">
        <div className="w-8 h-8 border-3 border-indigo-600 border-t-transparent rounded-full animate-spin mb-3"></div>
        <p className="text-sm font-medium text-slate-600">Detecting job details...</p>
      </div>
    );
  }

  // If no job is detected
  if (!job) {
    return (
      <div className="p-4 text-center bg-slate-50 border border-slate-200 rounded-xl my-2">
        <AlertCircle className="w-8 h-8 text-amber-500 mx-auto mb-2" />
        <h3 className="text-sm font-semibold text-slate-800 mb-1">
          Open a specific job posting to get started
        </h3>
        <p className="text-xs text-slate-500 mb-3">
          {isLinkedInPage
            ? "Select or navigate to a specific job posting on LinkedIn to inspect."
            : "Navigate to a specific job posting to track it manually."}
        </p>
        <button
          onClick={onRefresh}
          className="text-xs px-3 py-1.5 bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 font-medium rounded-lg shadow-2xs transition cursor-pointer"
        >
          Check Again
        </button>
      </div>
    );
  }

  const isTracked = isPopupApplicationTracked(application, canonicalInherited, resolvedStatus);
  const currentStatus = resolvedStatus || application?.status || "applied";
  const statusLabel = getApplicationStatusLabel(currentStatus);
  const sourceLabel = job.source === "linkedin" ? "LinkedIn" : job.source === "greenhouse" ? "Greenhouse" : "Website";

  const getStatusContainerClasses = () => {
    if (applicationLoading) return "bg-slate-50 border-slate-200";
    if (!isTracked) return "bg-slate-50 border-slate-200/80";
    switch (currentStatus) {
      case "interview":
        return "bg-amber-50/90 border-amber-200";
      case "rejected":
        return "bg-rose-50/90 border-rose-200";
      case "rejected_after_interview":
        return "bg-purple-50/90 border-purple-200";
      case "offer":
        return "bg-emerald-50/90 border-emerald-200";
      case "applied":
      default:
        return "bg-emerald-50/90 border-emerald-200";
    }
  };

  const getStatusTextClasses = () => {
    switch (currentStatus) {
      case "interview":
        return "text-amber-800";
      case "rejected":
        return "text-rose-800";
      case "rejected_after_interview":
        return "text-purple-800";
      case "offer":
        return "text-emerald-800";
      case "applied":
      default:
        return "text-emerald-800";
    }
  };

  const getStatusDateClasses = () => {
    switch (currentStatus) {
      case "interview":
        return "text-amber-700";
      case "rejected":
        return "text-rose-700";
      case "rejected_after_interview":
        return "text-purple-700";
      case "offer":
        return "text-emerald-700";
      case "applied":
      default:
        return "text-emerald-700";
    }
  };

  const getStatusBadgeClasses = () => {
    switch (currentStatus) {
      case "interview":
        return "bg-amber-100/80 text-amber-800 border-amber-200";
      case "rejected":
        return "bg-rose-100/80 text-rose-800 border-rose-200";
      case "rejected_after_interview":
        return "bg-purple-100/80 text-purple-800 border-purple-200";
      case "offer":
        return "bg-emerald-100/80 text-emerald-800 border-emerald-200";
      case "applied":
      default:
        return "bg-emerald-100/80 text-emerald-800 border-emerald-200";
    }
  };

  return (
    <div className="space-y-3.5">
      {/* Job Details Card */}
      <div className="bg-white border border-slate-200/80 rounded-xl p-4 shadow-2xs space-y-3.5">
        {/* Company & Title */}
        <div>
          <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-600 uppercase tracking-wider mb-1">
            <Building2 className="w-3.5 h-3.5" />
            <span className="truncate">{job.company}</span>
          </div>
          <h2 className="text-base font-bold text-slate-900 leading-snug break-words">
            {job.source === "linkedin" ? job.title : <input aria-label="Job title" placeholder="Job title" className="w-full border rounded px-1" value={job.title} onChange={(event) => onJobChange?.({ ...job, title: event.target.value })} />}
          </h2>
        </div>

        {job.source !== "linkedin" && (
          <div className="space-y-2 text-xs">
            <input aria-label="Company" className="w-full border rounded px-2 py-1" value={job.company} onChange={(event) => onJobChange?.({ ...job, company: event.target.value })} />
            <input aria-label="Location" className="w-full border rounded px-2 py-1" value={job.location} onChange={(event) => onJobChange?.({ ...job, location: event.target.value })} />
            <input aria-label="Job URL" className="w-full border rounded px-2 py-1" value={job.url} onChange={(event) => onJobChange?.({ ...job, url: event.target.value })} />
          </div>
        )}

        {/* Location & Job ID */}
        <div className="grid grid-cols-1 gap-2 pt-2 border-t border-slate-100 text-xs text-slate-600">
          <div className="flex items-center gap-2">
            <Briefcase className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <span>Source: {sourceLabel}</span>
          </div>
          <div className="flex items-center gap-2">
            <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <span className="truncate">{job.location}</span>
          </div>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Hash className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span className="font-mono text-slate-500">ID: {job.externalJobId}</span>
            </div>
            {job.url && (
              <a
                href={job.url}
                target="_blank"
                rel="noreferrer"
                className="text-indigo-600 hover:text-indigo-700 flex items-center gap-1 text-[11px] font-medium"
              >
                <span>View</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        </div>
      </div>

      {/* Firestore Error Alert */}
      {applicationError && (
        <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-xl text-rose-800 text-xs flex items-start justify-between gap-2">
          <div className="flex items-start gap-1.5">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div className="leading-tight">
              <span className="font-semibold block">Firestore Error:</span>
              <span>{applicationError}</span>
            </div>
          </div>
          {onClearError && (
            <button
              onClick={onClearError}
              className="text-rose-500 hover:text-rose-700 font-bold px-1 cursor-pointer"
              title="Dismiss"
            >
              &times;
            </button>
          )}
        </div>
      )}

      {/* Status Section */}
      <div
        className={`rounded-xl p-3.5 border transition-all ${getStatusContainerClasses()}`}
      >
        <div className="flex items-center justify-between">
          <div>
            <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
              Status
            </div>
            {applicationLoading ? (
              <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-500 mt-0.5">
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-400" />
                <span>Checking status...</span>
              </div>
            ) : isTracked ? (
              <div>
                <div className={`flex items-center gap-1.5 text-sm font-bold ${getStatusTextClasses()} mt-0.5`}>
                  {currentStatus === "applied" && (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  )}
                  {currentStatus === "interview" && (
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-500 shrink-0 inline-block" />
                  )}
                  <span>{statusLabel}</span>
                </div>
                {(resolvedAppliedAt || application?.appliedAt || !canonicalInherited) && (
                  <div className={`text-xs ${getStatusDateClasses()} font-medium mt-0.5`}>
                    {formatApplicationDate(resolvedAppliedAt ?? application?.appliedAt)}
                  </div>
                )}
              </div>
            ) : !canMutate ? (
              <div className="text-sm font-semibold text-slate-600 mt-0.5">
                Status could not be verified
              </div>
            ) : (
              <div className="text-sm font-semibold text-slate-700 mt-0.5">
                Not applied
              </div>
            )}
          </div>

          <div>
            {isTracked ? (
              <span className={`px-2 py-0.5 ${getStatusBadgeClasses()} text-[11px] font-semibold rounded-full border`}>
                Tracked
              </span>
            ) : !canMutate ? null : (
              <span className="px-2 py-0.5 bg-slate-200/80 text-slate-600 text-[11px] font-medium rounded-full">
                Not tracked
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Actions Section */}
      {canMutate && <div className="pt-1">
        {isTracked ? (
          /* Applied State: Shows Undo Button with inline confirmation */
          confirmingUndo ? (
            <div className="bg-rose-50/80 border border-rose-200 rounded-xl p-3 space-y-2.5">
              <p className="text-xs text-rose-800 font-medium text-center">
                Remove this application from your tracker?
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={async () => {
                    await onUndo();
                    setConfirmingUndo(false);
                  }}
                  className="py-2 px-3 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-semibold rounded-lg transition active:scale-[0.99] cursor-pointer flex items-center justify-center gap-1.5"
                >
                  {isMutating ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Removing...</span>
                    </>
                  ) : (
                    <span>Yes, Remove</span>
                  )}
                </button>
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={() => setConfirmingUndo(false)}
                  className="py-2 px-3 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold rounded-lg transition cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className={currentStatus === "saved" ? "grid grid-cols-2 gap-2" : ""}>
              {currentStatus === "saved" && (
                <button
                  type="button"
                  disabled={isMutating || applicationLoading}
                  onClick={onMarkApplied}
                  className="py-2.5 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 disabled:cursor-not-allowed text-white transition-all active:scale-[0.99] cursor-pointer"
                >
                  <Briefcase className="w-3.5 h-3.5" />
                  <span>Mark as Applied</span>
                </button>
              )}
              <button
                type="button"
                disabled={isMutating || applicationLoading}
                onClick={() => setConfirmingUndo(true)}
                className={`${currentStatus === "saved" ? "" : "w-full"} py-2.5 px-4 rounded-xl text-xs font-semibold flex items-center justify-center gap-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 transition-all shadow-2xs active:scale-[0.99] cursor-pointer`}
              >
                <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
                <span>Undo</span>
              </button>
            </div>
          )
        ) : (
          /* Untracked state: confirmation and draft are distinct actions. */
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={isMutating || applicationLoading}
              onClick={onSaveInProgress}
              className="py-2.5 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 bg-white hover:bg-slate-50 disabled:opacity-60 disabled:cursor-not-allowed border border-slate-300 text-slate-700 transition-all active:scale-[0.99] cursor-pointer"
            >
              <span>Save In Progress</span>
            </button>
            <button
              type="button"
              disabled={isMutating || applicationLoading}
              onClick={onMarkApplied}
              className="py-2.5 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 disabled:cursor-not-allowed text-white shadow-sm shadow-indigo-200 transition-all active:scale-[0.99] cursor-pointer"
            >
              {isMutating ? (
                <><RefreshCw className="w-4 h-4 animate-spin" /><span>Saving...</span></>
              ) : (
                <><Briefcase className="w-4 h-4" /><span>Mark as Applied</span></>
              )}
            </button>
          </div>
        )}
      </div>}
    </div>
  );
};
