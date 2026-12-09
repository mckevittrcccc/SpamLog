import type { BlobState, LocalUploadState, PreservationState } from "./enums";

/**
 * The state the user sees for one evidence import. Phone state applies until
 * the server holds the bytes; from then on the blob's state decides. Nothing
 * reads "backed up" unless the backup job confirmed the blob in a snapshot.
 *
 * `blob` is null when the server has no row for this hash (yet).
 */
export function effectivePreservation(
  local: LocalUploadState | null,
  blob: BlobState | null,
): PreservationState {
  if (blob === "failed") return "failed";
  if (blob === "backed_up") return "backed_up";
  if (blob === "preserved") return "preserved_primary";
  if (blob === "verified") return "server_verified";
  // blob is "received" (unverified bytes) or absent: the phone's view decides.
  switch (local) {
    case "failed":
      return "failed";
    case "uploading":
      return "uploading";
    case "uploaded":
      // Server acknowledged but has not verified yet; still in flight.
      return "uploading";
    case "awaiting_upload":
      return "awaiting_upload";
    case "imported_local":
      return "imported_local";
    case null:
      // Record known to the server (e.g. viewed on the web) but bytes not yet received.
      return blob === "received" ? "uploading" : "awaiting_upload";
  }
}

/** Evidence that would be lost if the phone disappeared right now. */
export function isAtRisk(state: PreservationState): boolean {
  return state !== "preserved_primary" && state !== "backed_up";
}

export const PRESERVATION_LABEL: Record<PreservationState, string> = {
  imported_local: "On phone only",
  awaiting_upload: "Waiting to upload",
  uploading: "Uploading",
  server_verified: "Received, hash verified",
  preserved_primary: "Preserved on server",
  backed_up: "Backed up",
  failed: "Needs attention",
};
