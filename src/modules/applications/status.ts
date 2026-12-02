/*
 * Client-safe status values and type. No server imports: client components can
 * import "@intgetion/applications/status" without pulling the service entry.
 */

/** Section 4.2. Terminal statuses have no outgoing edge. */
export const APPLICATION_STATUSES = [
  "applied",
  "viewed",
  "shortlisted",
  "interview",
  "offer",
  "hired",
  "rejected",
  "withdrawn",
] as const;

export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const TERMINAL_APPLICATION_STATUSES = [
  "hired",
  "rejected",
  "withdrawn",
] as const satisfies readonly ApplicationStatus[];
