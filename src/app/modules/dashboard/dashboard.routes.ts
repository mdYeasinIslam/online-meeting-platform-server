import { Router } from "express";
import { Types, type PipelineStage } from "mongoose";
import { z } from "zod";
import { requireAuth } from "../auth/session.js";
import { Meeting } from "../meeting/meeting.model.js";
import { MeetingAttendance } from "../meeting/attendance.model.js";
import { RecordingCopy } from "../meeting/updated/recording.modelCopy.js";
import { User } from "../user/user.model.js";
import {
  attendedLookup,
  attendanceByMeeting,
  pageFacet,
  pageInput,
  pageMetadata,
  pageSize,
} from "../../shared/dashboard-data.js";

function meetingScope(
  userId: string,
  type: "hosted" | "attended" | "all",
): PipelineStage[] {
  const hostUserId = new Types.ObjectId(userId);
  if (type === "hosted") return [{ $match: { hostUserId } }];
  return [
    ...(type === "attended"
      ? [{ $match: { hostUserId: { $ne: hostUserId } } }]
      : []),
    attendedLookup(userId, "$roomId"),
    {
      $match:
        type === "attended"
          ? { "ownAttendance.0": { $exists: true } }
          : { $or: [{ hostUserId }, { "ownAttendance.0": { $exists: true } }] },
    },
    { $unset: "ownAttendance" },
  ];
}

function participantScope(userId: string): PipelineStage[] {
  return [
    { $match: { userId: { $ne: userId } } },
    attendedLookup(userId, "$meetingId"),
    {
      $lookup: {
        from: Meeting.collection.name,
        localField: "meetingId",
        foreignField: "roomId",
        pipeline: [{ $project: { title: 1, hostUserId: 1 } }],
        as: "meeting",
      },
    },
    {
      $match: {
        $or: [
          { "ownAttendance.0": { $exists: true } },
          { "meeting.hostUserId": new Types.ObjectId(userId) },
        ],
      },
    },
  ];
}

export function dashboardRoutes() {
  const router = Router();
  router.use(requireAuth);
  router.get("/overview", async (req, res) => {
    const userId = req.authUser!.id;
    const [hostedMeetings, attended, recordings, recentMeetings, participants] =
      await Promise.all([
        Meeting.countDocuments({ hostUserId: userId }),
        Meeting.aggregate([
          ...meetingScope(userId, "attended"),
          { $count: "total" },
        ]),
        RecordingCopy.countDocuments({ hostUserId: userId, deletedAt: null }),
        Meeting.aggregate([
          ...meetingScope(userId, "all"),
          { $sort: { createdAt: -1, _id: -1 } },
          { $limit: 5 },
          { $project: { roomId: 1, title: 1, status: 1, createdAt: 1 } },
        ]),
        MeetingAttendance.aggregate([
          ...participantScope(userId),
          { $group: { _id: "$participantIdentity" } },
          { $count: "total" },
        ]),
      ]);
    res.json({
      counts: {
        hostedMeetings,
        attendedMeetings: attended[0]?.total ?? 0,
        participants: participants[0]?.total ?? null,
        recordings,
      },
      attendanceCoverage: "unknown",
      recentMeetings,
    });
  });
  router.get("/meetings", async (req, res) => {
    const page = pageInput(req.query.page);
    const type = z
      .enum(["hosted", "attended"])
      .default("hosted")
      .parse(req.query.type);
    const [result] = await Meeting.aggregate([
      ...meetingScope(req.authUser!.id, type),
      { $sort: { createdAt: -1, _id: -1 } },
      pageFacet(page),
    ]);
    const rows: {
      roomId: string;
      hostUserId: Types.ObjectId;
      title: string;
      status: string;
      createdAt: Date;
    }[] = result.items;
    const [attendance, hosts] = await Promise.all([
      attendanceByMeeting(rows.map((row) => row.roomId)),
      User.find({ _id: { $in: rows.map((row) => row.hostUserId) } })
        .select("displayName")
        .lean(),
    ]);
    const hostMap = new Map(
      hosts.map((user) => [String(user._id), user.displayName]),
    );
    res.json({
      meetings: rows.map((row) => ({
        roomId: row.roomId,
        title: row.title,
        hostName: hostMap.get(String(row.hostUserId)) ?? "Unknown host",
        status: row.status,
        createdAt: row.createdAt,
        participantCount: attendance.get(row.roomId)!.intervalCount,
        attendance: attendance.get(row.roomId),
        type,
      })),
      ...pageMetadata(page, result.count[0]?.total ?? 0),
    });
  });
  router.get("/meetings/:roomId", async (req, res) => {
    const page = pageInput(req.query.page);
    const roomId = z.string().min(1).max(200).parse(req.params.roomId);
    const meeting = await Meeting.findOne({ roomId }).lean();
    if (!meeting) return res.status(404).json({ error: "Meeting not found." });
    const userId = req.authUser!.id;
    const isHost = String(meeting.hostUserId) === userId;
    const hasAttendance = await MeetingAttendance.exists({
      meetingId: roomId,
      userId,
    });
    if (!isHost && !hasAttendance)
      return res.status(404).json({ error: "Meeting not found." });
    const [
      host,
      participantSessions,
      uniqueParticipants,
      participants,
      participantSessionGroups,
      recording,
    ] = await Promise.all([
      User.findById(meeting.hostUserId).select("displayName email").lean(),
      MeetingAttendance.countDocuments({ meetingId: roomId }),
      MeetingAttendance.aggregate<{
        _id: "authenticated" | "guest";
        count: number;
      }>([
        { $match: { meetingId: roomId } },
        {
          $group: {
            _id: {
              type: "$participantType",
              // Authenticated identities are deduplicated by verified account ID;
              // guests use the stable LiveKit identity recorded for their admission.
              person: {
                $cond: [
                  { $eq: ["$participantType", "authenticated"] },
                  { $ifNull: ["$userId", "$participantIdentity"] },
                  "$participantIdentity",
                ],
              },
            },
          },
        },
        { $group: { _id: "$_id.type", count: { $sum: 1 } } },
      ]),
      MeetingAttendance.find({ meetingId: roomId })
        .sort({ joinedAt: 1, _id: 1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .select(
          "displayName participantType userId participantIdentity joinedAt leftAt durationSeconds incomplete leaveReason",
        )
        .lean(),
      MeetingAttendance.aggregate<{
        _id: { type: "authenticated" | "guest"; person: string };
        count: number;
      }>([
        { $match: { meetingId: roomId } },
        {
          $group: {
            _id: {
              type: "$participantType",
              person: {
                $cond: [
                  { $eq: ["$participantType", "authenticated"] },
                  { $ifNull: ["$userId", "$participantIdentity"] },
                  "$participantIdentity",
                ],
              },
            },
            count: { $sum: 1 },
          },
        },
      ]),
      RecordingCopy.findOne({ roomId, deletedAt: null })
        .sort({ createdAt: -1 })
        .select("_id title status createdAt startedAt endedAt durationSeconds")
        .lean(),
    ]);
    const sessionCountByPerson = new Map(
      participantSessionGroups.map((group) => [
        `${group._id.type}:${group._id.person}`,
        group.count,
      ]),
    );
    const authenticatedIds = isHost
      ? [
          ...new Set(
            participants.flatMap((participant) =>
              participant.participantType === "authenticated" &&
              participant.userId
                ? [participant.userId]
                : [],
            ),
          ),
        ]
      : [];
    const participantUsers = authenticatedIds.length
      ? await User.find({ _id: { $in: authenticatedIds } })
          .select("email")
          .lean()
      : [];
    const emailByUserId = new Map(
      participantUsers.map((participant) => [
        String(participant._id),
        participant.email,
      ]),
    );
    const hasAttendanceData = participantSessions > 0;
    res.json({
      meeting: {
        roomId: meeting.roomId,
        title: meeting.title,
        hostUserId: String(meeting.hostUserId),
        status: meeting.status,
        createdAt: meeting.createdAt,
        startedAt: meeting.startedAt ?? null,
        endedAt: meeting.endedAt,
        maxParticipants: meeting.maxParticipants,
        host: host
          ? {
              displayName: host.displayName,
              ...(isHost && host.email ? { email: host.email } : {}),
            }
          : null,
      },
      participants: participants.map((participant) => ({
        displayName: participant.displayName,
        participantType: participant.participantType,
        ...(isHost &&
        participant.participantType === "authenticated" &&
        participant.userId &&
        emailByUserId.has(participant.userId)
          ? { email: emailByUserId.get(participant.userId) }
          : {}),
        sessionCount:
          sessionCountByPerson.get(
            `${participant.participantType}:${participant.participantType === "authenticated" ? (participant.userId ?? participant.participantIdentity) : participant.participantIdentity}`,
          ) ?? 1,
        joinedAt: participant.joinedAt,
        leftAt: participant.leftAt,
        durationSeconds: participant.durationSeconds,
        incomplete: participant.incomplete,
        leaveReason: participant.leaveReason,
      })),
      recording: recording
        ? {
            id: String(recording._id),
            title: recording.title,
            status: recording.status,
            createdAt: recording.createdAt,
            startedAt: recording.startedAt,
            endedAt: recording.endedAt,
            durationSeconds: recording.durationSeconds,
          }
        : null,
      attendance: {
        state: hasAttendanceData ? "available" : "unavailable",
        coverage: "unknown",
      },
      totalParticipants: hasAttendanceData
        ? uniqueParticipants.reduce((sum, row) => sum + row.count, 0)
        : null,
      participantSessions: hasAttendanceData ? participantSessions : null,
      participantCounts: hasAttendanceData
        ? Object.fromEntries(
            uniqueParticipants.map((row) => [row._id, row.count]),
          )
        : null,
      ...pageMetadata(page, participantSessions),
    });
  });
  router.get("/participants", async (req, res) => {
    const page = pageInput(req.query.page);
    const [result] = await MeetingAttendance.aggregate([
      ...participantScope(req.authUser!.id),
      { $sort: { joinedAt: -1, _id: -1 } },
      {
        $project: {
          _id: 0,
          id: { $toString: "$_id" },
          meetingId: 1,
          meetingTitle: {
            $ifNull: [{ $arrayElemAt: ["$meeting.title", 0] }, "Meeting"],
          },
          displayName: 1,
          participantType: 1,
          joinedAt: 1,
          leftAt: 1,
          durationSeconds: 1,
          incomplete: 1,
        },
      },
      pageFacet(page),
    ]);
    res.json({
      items: result.items,
      ...pageMetadata(page, result.count[0]?.total ?? 0),
    });
  });
  return router;
}
