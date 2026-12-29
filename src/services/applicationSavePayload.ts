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
    if (existingApplication?.atsJobId === application.atsJobId && application.atsProvider && existingApplication.atsProvider && existingApplication.atsProvider !== application.atsProvider) {
      throw new Error("Application has conflicting canonical provider metadata.");
    }
    if (existingApplication?.atsJobId === application.atsJobId && application.atsUrl && existingApplication.atsUrl && existingApplication.atsUrl !== application.atsUrl) {
      throw new Error("Application has conflicting canonical URL metadata.");
    }
    payload.trackingVersion = application.trackingVersion || 2;
    payload.atsJobId = application.atsJobId;
    payload.atsProvider = application.atsProvider;
    if (application.atsUrl) payload.atsUrl = application.atsUrl;
    if (application.atsDiscoveredAt) payload.atsDiscoveredAt = application.atsDiscoveredAt;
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

export function assertSavePreservesExistingApplication(existing: Application | null): void {
  if (existing && existing.status !== "saved") {
    throw new Error("An existing application was preserved. Its lifecycle status will not be replaced by Save.");
  }
}

export function assertMarkAppliedPreservesExistingApplication(existing: Application | null, nextAtsJobId?: string): void {
  if (existing && existing.status !== "saved" && existing.status !== "applied") {
    throw new Error("An existing application was preserved. Marking this posting Applied would replace its lifecycle status.");
  }
  if (existing?.atsJobId && nextAtsJobId && existing.atsJobId !== nextAtsJobId) {
    throw new Error("Application is already linked to another ATS job.");
  }
}
