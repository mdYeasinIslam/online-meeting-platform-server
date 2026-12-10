import { z } from "zod";
import type { PipelineStage } from "mongoose";
import { MeetingAttendance } from "../modules/meeting/attendance.model.js";

export const pageSize = 20;
export const pageInput = (value: unknown) => z.coerce.number().int().min(1).max(Math.floor(Number.MAX_SAFE_INTEGER / pageSize)).default(1).parse(value);
export const pageMetadata = (page: number, total: number) => ({ page, pageSize, total, hasMore: page * pageSize < total });
export const pageFacet = (page: number): PipelineStage => ({
  $facet: { items: [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }], count: [{ $count: "total" }] },
});

// No persisted coverage-start timestamp or complete-coverage marker exists today.
// Never use deployment dates, the earliest event, or admission approvals as proof.
// "complete" is reserved for a future independently verified coverage source.
export function attendanceSummary(intervalCount: number, coverage: "unknown" | "complete" = "unknown") {
  const state = intervalCount > 0 ? "available" : coverage === "complete" ? "confirmed_zero" : "unavailable";
  return { state, coverage, intervalCount: state === "unavailable" ? null : intervalCount };
}

export async function attendanceByMeeting(roomIds: string[]) {
  const rows = await MeetingAttendance.aggregate<{ _id: string; count: number }>([
    { $match: { meetingId: { $in: roomIds } } },
    { $group: { _id: "$meetingId", count: { $sum: 1 } } },
  ]);
  const counts = new Map(rows.map(row => [row._id, row.count]));
  return new Map(roomIds.map(id => [id, attendanceSummary(counts.get(id) ?? 0)]));
}

// A bounded existence lookup keeps membership in MongoDB instead of loading a
// capped list of attendance rows or an unbounded array of room IDs into Node.
export function attendedLookup(userId: string, roomField: string): PipelineStage {
  return { $lookup: {
    from: MeetingAttendance.collection.name,
    let: { room: roomField },
    pipeline: [
      { $match: { userId, $expr: { $eq: ["$meetingId", "$$room"] } } },
      { $limit: 1 }, { $project: { _id: 1 } },
    ],
    as: "ownAttendance",
  } };
}
