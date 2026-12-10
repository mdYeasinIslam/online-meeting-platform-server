export type AdminMeetingTerminationOutcomes = {
  recordingStop: "succeeded" | "not_required" | "failed";
  roomTermination: "succeeded" | "already_ended" | "failed";
  recordingStatus?: string;
  recordingErrorCode?: string;
  roomErrorCode?: string;
};

/** Safe operational context only; never carries provider errors or storage URLs. */
export class AdminMeetingTerminationError extends Error {
  constructor(
    readonly outcomes: AdminMeetingTerminationOutcomes,
    readonly code = "MEETING_TERMINATION_FAILED",
  ) {
    super("Admin meeting termination did not complete successfully.");
    this.name = "AdminMeetingTerminationError";
  }
}
