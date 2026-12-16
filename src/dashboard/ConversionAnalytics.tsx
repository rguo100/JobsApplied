import React from "react";
import type { ConversionAnalytics as ConversionAnalyticsData } from "./utils/conversionAnalytics";
import { formatConversionPercentage } from "./utils/conversionAnalytics";

interface ConversionAnalyticsProps {
  analytics: ConversionAnalyticsData;
}

export const ConversionAnalytics: React.FC<ConversionAnalyticsProps> = ({ analytics }) => {
  const funnel = [
    { label: "Submitted Applications", value: analytics.submitted, color: "bg-blue-500" },
    { label: "Reached Interview", value: analytics.reachedInterview, color: "bg-amber-500" },
  ];

  return (
    <section aria-labelledby="conversion-analytics-heading" className="mb-6 rounded-xl border border-gray-200 bg-white p-4 shadow-xs sm:p-5">
      <div className="mb-4">
        <h2 id="conversion-analytics-heading" className="text-sm font-semibold text-gray-900">Interview Conversion Analytics</h2>
        <p className="mt-1 text-xs text-gray-500">Interview conversion follows Search, Company, and Application Date filters; it ignores Status.</p>
      </div>

      <div className="grid grid-cols-1 gap-3">
        <article className="w-full max-w-md rounded-lg border border-gray-200 bg-gray-50 p-3 sm:p-4">
          <h3 className="text-xs font-semibold text-gray-600">Interview Conversion Rate</h3>
          <p className="mt-2 text-2xl font-bold text-amber-700">{formatConversionPercentage(analytics.interviewConversionRate)}</p>
          <p className="mt-1 text-xs font-medium text-gray-800">{analytics.reachedInterview} / {analytics.submitted}</p>
          <p className="mt-1 text-xs text-gray-500">Interview, Rejected After Interview, or Offer</p>
        </article>

        {/* Offer Conversion Rate remains available in the analytics model for a later UI restoration.
        <article className="rounded-lg border border-gray-200 bg-gray-50 p-3 sm:p-4">
          <h3 className="text-xs font-semibold text-gray-600">Offer Conversion Rate</h3>
          <p className="mt-2 text-2xl font-bold text-emerald-700">{formatConversionPercentage(analytics.offerConversionRate)}</p>
          <p className="mt-1 text-xs font-medium text-gray-800">{analytics.receivedOffer} / {analytics.submitted}</p>
          <p className="mt-1 text-xs text-gray-500">Submitted applications with an offer</p>
        </article>
        */}

        {/* Interview-to-Offer Rate remains available in the analytics model for a later UI restoration.
        <article className="rounded-lg border border-gray-200 bg-gray-50 p-3 sm:p-4">
          <h3 className="text-xs font-semibold text-gray-600">Interview-to-Offer Rate</h3>
          <p className="mt-2 text-2xl font-bold text-violet-700">{formatConversionPercentage(analytics.interviewToOfferRate)}</p>
          <p className="mt-1 text-xs font-medium text-gray-800">{analytics.interviewAndOffer} / {analytics.reachedInterview}</p>
          <p className="mt-1 text-xs text-gray-500">Interviewed applications with offer evidence</p>
        </article>
        */}
      </div>

      <div className="mt-5">
        <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-gray-500">Interview Funnel</h3>
        <div className="space-y-3" role="img" aria-label={`Interview conversion counts: ${funnel.map((stage) => `${stage.label}: ${stage.value}`).join(", ")}`}>
          {funnel.map((stage) => {
            const width = analytics.submitted === 0 ? 0 : Math.min(100, stage.value / analytics.submitted * 100);
            return (
              <div key={stage.label} className="grid grid-cols-[minmax(8rem,1fr)_minmax(5rem,2fr)_2.5rem] items-center gap-3">
                <span className="text-xs text-gray-600">{stage.label}</span>
                <div className="h-2.5 overflow-hidden rounded-full bg-gray-100">
                  <div className={`h-full rounded-full ${stage.color}`} style={{ width: `${width}%` }} />
                </div>
                <span className="text-right text-xs font-semibold tabular-nums text-gray-800">{stage.value}</span>
              </div>
            );
          })}
          {/* Received Offer bar retained for future restoration.
          <div className="grid grid-cols-[minmax(8rem,1fr)_minmax(5rem,2fr)_2.5rem] items-center gap-3">
            <span className="text-xs text-gray-600">Received Offer</span>
            <div className="h-2.5 overflow-hidden rounded-full bg-gray-100">
              <div className="h-full rounded-full bg-emerald-500" style={{ width: `${analytics.submitted === 0 ? 0 : Math.min(100, analytics.receivedOffer / analytics.submitted * 100)}%` }} />
            </div>
            <span className="text-right text-xs font-semibold tabular-nums text-gray-800">{analytics.receivedOffer}</span>
          </div>
          */}
        </div>
        <p className="mt-3 text-[11px] leading-relaxed text-gray-500">The model stores each application’s latest status only, so Offer is treated as having reached the interview stage for conversion analytics. Ordinary Rejected does not establish interview participation.</p>
      </div>
    </section>
  );
};
