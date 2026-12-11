import type { Application } from "../types/application";

type SaveApplicationInput = Omit<Application, "createdAt" | "updatedAt"> & {
  createdAt?: Application["createdAt"];
  updatedAt?: Application["updatedAt"];
};

export function createApplicationSavePayload<TServerTimestamp>(
  application: SaveApplicationInput,
  existingApplication: Application | null,
  createServerTimestamp: () => TServerTimestamp
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    source: application.source,
    externalJobId: application.externalJobId,
    company: application.company,
    title: application.title,
    location: application.location,
    url: application.url,
    status: application.status,
    updatedAt: createServerTimestamp(),
  };

  if (application.atsJobId) {
    if (existingApplication?.atsJobId && existingApplication.atsJobId !== application.atsJobId) {
      throw new Error("Application is already linked to another ATS job.");
    }
    payload.trackingVersion = application.trackingVersion || 2;
    payload.atsJobId = application.atsJobId;
    payload.atsProvider = application.atsProvider;
    if (application.atsUrl) payload.atsUrl = application.atsUrl;
  }

  if (!existingApplication) {
    payload.createdAt = createServerTimestamp();
    payload.appliedAt =
      application.status === "applied" ? createServerTimestamp() : null;
  } else if (!existingApplication.appliedAt && application.status === "applied") {
    payload.appliedAt = createServerTimestamp();
  }

  return payload;
}
