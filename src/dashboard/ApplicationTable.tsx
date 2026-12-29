import React from "react";
import { ApplicationDocument, ApplicationStatus } from "../types/application";
import { StatusBadge } from "./StatusBadge";
import { formatApplicationDate } from "./utils/formatApplicationDate";
import { ExternalLink, Trash2 } from "lucide-react";

interface ApplicationTableProps {
  applications: ApplicationDocument[];
  onStatusChange: (app: ApplicationDocument, newStatus: ApplicationStatus) => Promise<void>;
  onRequestDelete: (app: ApplicationDocument) => void;
}

function formatSource(source?: string): string {
  if (!source) return "—";
  if (source.toLowerCase() === "linkedin") return "LinkedIn";
  return source.charAt(0).toUpperCase() + source.slice(1);
}

export const ApplicationTable: React.FC<ApplicationTableProps> = ({
  applications,
  onStatusChange,
  onRequestDelete,
}) => {
  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-xs overflow-hidden">
      <div className="max-w-full overflow-x-auto overscroll-x-contain">
        <table className="w-full min-w-[960px] table-fixed divide-y divide-gray-200 text-left text-sm">
          <colgroup>
            {/* Fixed widths protect the table from malformed free-text metadata.
                Status and action controls receive the space they require; the
                Company truncates and Job Title wraps within their assigned widths. */}
            <col className="w-[7.5rem]" />
            <col className="w-[16rem]" />
            <col className="w-[12.5rem]" />
            <col className="w-[6.5rem]" />
            <col className="w-[5.5rem]" />
            <col className="w-[11.5rem]" />
          </colgroup>
          <thead className="bg-gray-50 text-gray-500 font-medium text-xs uppercase tracking-wider">
            <tr>
              <th scope="col" className="px-6 py-3.5">
                Company
              </th>
              <th scope="col" className="px-6 py-3.5">
                Job Title
              </th>
              <th scope="col" className="px-6 py-3.5">
                Status
              </th>
              <th scope="col" className="px-6 py-3.5">
                Applied Date
              </th>
              <th scope="col" className="px-6 py-3.5">
                Source
              </th>
              <th scope="col" className="px-6 py-3.5 text-right">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 bg-white">
            {applications.map((app) => {
              const formattedDate = formatApplicationDate(app.appliedAt);

              return (
                <tr
                  key={app.documentId}
                  className="hover:bg-gray-50/80 transition-colors"
                >
                  {/* Company */}
                  <td
                    className="px-4 py-4 align-middle font-semibold text-gray-900 truncate"
                    title={app.company || undefined}
                  >
                    {app.company || "—"}
                  </td>

                  {/* Job Title */}
                  <td
                    className="px-4 py-4 align-middle text-gray-800 font-medium whitespace-normal break-words"
                  >
                    {app.title || "—"}
                  </td>

                  {/* Status */}
                  <td className="px-4 py-4 align-middle whitespace-nowrap">
                    {app.canonicalStatusConflict ? (
                      <span className="inline-flex rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800" role="status">
                        Status could not be confirmed
                      </span>
                    ) : (
                      <StatusBadge status={app.status} onStatusChange={app.canonicalStatusInherited ? undefined : (newStatus) => onStatusChange(app, newStatus)} />
                    )}
                  </td>

                  {/* Applied Date */}
                  <td className="px-4 py-4 align-middle text-gray-500 whitespace-nowrap">
                    {formattedDate}
                  </td>

                  {/* Source */}
                  <td className="px-4 py-4 align-middle text-gray-500 whitespace-nowrap">
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-700">
                      {formatSource(app.source)}
                    </span>
                  </td>

                  {/* Actions */}
                  <td className="px-3 py-4 align-middle whitespace-nowrap text-right space-x-2">
                    {app.url ? (
                      <a
                        href={app.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-md text-xs font-medium text-violet-700 bg-violet-50 hover:bg-violet-100 border border-violet-200 transition"
                        title="Open original job posting in a new tab"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>Open Job</span>
                      </a>
                    ) : (
                      <span className="text-gray-300 text-xs">—</span>
                    )}

                    {app.canonicalStatusConflict || app.canonicalStatusInherited ? (
                      <span className="text-gray-300 text-xs" title="Actions are unavailable for a canonical cross-posting row">—</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onRequestDelete(app)}
                        className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-md text-xs font-medium text-gray-600 hover:text-rose-700 bg-white hover:bg-rose-50 border border-gray-200 hover:border-rose-200 transition"
                        title="Remove application"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete</span>
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
