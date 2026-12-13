import { randomBytes } from "node:crypto";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { configureGoogle } from "../auth/google.js";
import { HttpError } from "../../shared/errors.js";
import { establishAdminSession, requireAdmin } from "../auth/admin-session.js";
import { saveSession } from "../auth/session.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { User, publicUser } from "../user/user.model.js";
import { Meeting } from "../meeting/meeting.model.js";
import { MeetingAttendance, MeetingAttendanceEvent } from "../meeting/attendance.model.js";
import { JoinRequestCopy } from "../meeting/updated/join-request.modelCopy.js";
import { ConversationEventCopy } from "../meeting/updated/conversation.modelCopy.js";
import { RecordingCopy } from "../meeting/updated/recording.modelCopy.js";
import type { RecordingServiceCopy } from "../meeting/updated/recording-serviceCopy.js";
import {
  updateAdminRole,
  withAdminMutationLock,
} from "./admin-bootstrap.service.js";
import { AdminAuditEvent } from "./admin-audit.model.js";
import { AdminMeetingTerminationError } from "./admin-meeting-termination.js";

import {
  attendanceByMeeting,
  pageInput,
  pageSize,
} from "../../shared/dashboard-data.js";
const emailInput = z
  .string()
  .trim()
  .email()
  .max(254)
  .transform((v) => v.toLowerCase());
const objectIdInput = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id.");
const emptyBody = z.object({}).strict();
export function adminRoutes(
  config: AppConfig,
  recordings: RecordingServiceCopy,
  terminate: (roomId: string, actorId: string) => Promise<unknown>,
  passport?: ReturnType<typeof configureGoogle>,
) {
  const router = Router();
  if (passport) router.use(passport.initialize());
  const loginLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
  router.get("/auth/csrf", async (req, res) => {
    req.session.csrfToken ??= randomBytes(32).toString("hex");
    await saveSession(req);
    res.json({ csrfToken: req.session.csrfToken });
  });
  router.post("/auth/login", loginLimit, async (req, res) => {
    const input = z
      .object({ email: emailInput, password: z.string().min(1).max(128) })
      .strict()
      .parse(req.body);
    const user = await User.findOne({ email: input.email }).select(
      "+passwordHash",
    );
    const matches = await verifyPassword(
      input.password,
      user?.passwordHash ?? undefined,
    );
    if (
      !user ||
      !matches ||
      user.status !== "active" ||
      user.role !== "admin" ||
      !config.adminEmails.includes(user.email)
    )
      throw new HttpError(401, "Invalid admin credentials.");
    await establishAdminSession(req, user.id);
    await AdminAuditEvent.create({
      action: "admin.authenticated",
      actorUserId: user.id,
      targetType: "admin_session",
      targetId: user.id,
      outcome: "succeeded",
    });
    res.json({ admin: publicUser(user) });
  });
  router.get("/auth/google", (req, res, next) => {
    if (!passport || !config.google)
      throw new HttpError(503, "Admin Google sign-in is not configured.");
    req.session.returnTo = "/admin";
    void saveSession(req)
      .then(() =>
        passport.authenticate("google", {
          scope: ["profile", "email"],
          session: false,
        })(req, res, next),
      )
      .catch(next);
  });
  router.get("/auth/google/callback", (req, res, next) => {
    if (!passport || !config.google) {
      next(new HttpError(503, "Admin Google sign-in is not configured."));
      return;
    }
    passport.authenticate(
      "google",
      { session: false },
      (error: unknown, user: Express.User | false | null) => {
        void (async () => {
          if (error || !user) {
            res.redirect(
              new URL(
                "/admin/login?error=google-failed",
                config.frontendOrigin,
              ).toString(),
            );
            return;
          }
          const record = await User.findById(user.id);
          if (
            !record ||
            record.status !== "active" ||
            record.role !== "admin" ||
            !config.adminEmails.includes(record.email.toLowerCase())
          ) {
            res.redirect(
              new URL(
                "/admin/login?error=not-admin",
                config.frontendOrigin,
              ).toString(),
            );
            return;
          }
          await establishAdminSession(req, record.id);
          await AdminAuditEvent.create({
            action: "admin.authenticated",
            actorUserId: record.id,
            targetType: "admin_session",
            targetId: record.id,
            outcome: "succeeded",
          });
          res.redirect(new URL("/admin", config.frontendOrigin).toString());
        })().catch(next);
      },
    )(req, res, next);
  });
  router.get("/auth/me", requireAdmin(config), (req, res) =>
    res.json({ admin: req.adminUser }),
  );
  router.post("/auth/logout", async (req, res) => {
    if (req.session.adminUserId)
      await AdminAuditEvent.create({
        action: "admin.signed_out",
        actorUserId: req.session.adminUserId,
        targetType: "admin_session",
        targetId: req.session.adminUserId,
        outcome: "succeeded",
      });
    await new Promise<void>((resolve, reject) =>
      req.session.destroy((error) => (error ? reject(error) : resolve())),
    );
    res.clearCookie("lets-talk.admin.sid", {
      httpOnly: true,
      secure: config.production,
      sameSite: config.cookieSameSite,
      path: "/api/admin",
    });
    res.status(204).end();
  });

  router.use(requireAdmin(config));
  router.get("/overview", async (_req, res) => {
    const [
      users,
      meetings,
      activeMeetings,
      attendanceCount,
      recordingsCount,
      recentUsers,
      recentMeetings,
      completedRecordings,
    ] = await Promise.all([
      User.countDocuments(),
      Meeting.countDocuments(),
      Meeting.countDocuments({ status: "active" }),
      MeetingAttendance.countDocuments(),
      RecordingCopy.countDocuments({ deletedAt: null }),
      User.find()
        .sort({ createdAt: -1, _id: -1 })
        .limit(5)
        .select("displayName email createdAt role status")
        .lean(),
      Meeting.find().sort({ createdAt: -1, _id: -1 }).limit(5).lean(),
      RecordingCopy.find({ deletedAt: null, status: "completed" })
        .select("sizeBytes")
        .lean(),
    ]);
    const storageBytes = completedRecordings.every(
      (r) => typeof r.sizeBytes === "number",
    )
      ? completedRecordings.reduce((n, r) => n + r.sizeBytes!, 0)
      : null;
    res.json({
      metrics: {
        totalUsers: users,
        totalMeetings: meetings,
        activeMeetings,
        attendanceRecords: attendanceCount,
        totalRecordings: recordingsCount,
        storageBytes,
      },
      recentUsers,
      recentMeetings,
    });
  });
  router.get("/users", async (req, res) => {
    const page = pageInput(req.query.page);
    const search =
      typeof req.query.search === "string"
        ? req.query.search.trim().slice(0, 100)
        : "";
    const role =
      req.query.role === "admin" || req.query.role === "user"
        ? req.query.role
        : undefined;
    const status =
      req.query.status === "active" || req.query.status === "disabled"
        ? req.query.status
        : undefined;
    const filter: Record<string, unknown> = {};
    if (search)
      filter.$or = [
        { email: { $regex: escapeRegex(search), $options: "i" } },
        { displayName: { $regex: escapeRegex(search), $options: "i" } },
      ];
    if (role) filter.role = role;
    if (status) filter.status = status;
    const [items, total] = await Promise.all([
      User.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .select("displayName email role status createdAt")
        .lean(),
      User.countDocuments(filter),
    ]);
    res.json({
      items: items.map((u) => ({
        id: String(u._id),
        displayName: u.displayName,
        email: u.email,
        role: u.role,
        status: u.status,
        createdAt: u.createdAt,
      })),
      page,
      pageSize,
      total,
      hasMore: page * pageSize < total,
    });
  });
  router.get("/users/:userId", async (req, res) => {
    const user = await User.findById(req.params.userId)
      .select("displayName email role status createdAt")
      .lean();
    if (!user) throw new HttpError(404, "User not found.");
    const [hosted, attended] = await Promise.all([
      Meeting.find({ hostUserId: user._id })
        .sort({ createdAt: -1, _id: -1 })
        .limit(8)
        .lean(),
      MeetingAttendance.find({ userId: String(user._id) })
        .sort({ joinedAt: -1, _id: -1 })
        .limit(8)
        .lean(),
    ]);
    res.json({
      user: {
        id: String(user._id),
        displayName: user.displayName,
        email: user.email,
        role: user.role,
        status: user.status,
        createdAt: user.createdAt,
      },
      hostedMeetings: hosted,
      attendedMeetings: attended,
    });
  });
  router.post("/users/:userId/status", async (req, res) => {
    const { status } = z
      .object({ status: z.enum(["active", "disabled"]) })
      .strict()
      .parse(req.body);
    const target = await User.findById(req.params.userId);
    if (!target) throw new HttpError(404, "User not found.");
    if (
      String(req.params.userId) === req.adminUser!.id &&
      status === "disabled"
    )
      throw new HttpError(409, "You cannot disable your own admin account.");
    const operationId = randomBytes(12).toString("hex");
    const audit = await AdminAuditEvent.create({
      action: "admin.user_status_changed",
      actorUserId: req.adminUser!.id,
      targetType: "user",
      targetId: target.id,
      operationId,
      before: { status: target.status },
      after: { status },
      outcome: "pending",
    });
    try {
      await withAdminMutationLock(async () => {
        const current = await User.findById(target.id);
        if (!current) throw new HttpError(404, "User not found.");
        if (current.role === "admin" && status === "disabled")
          await assertNotLastAdmin(current.id, config.adminEmails);
        current.status = status;
        await current.save();
      });
      await AdminAuditEvent.updateOne(
        { _id: audit._id },
        { $set: { outcome: "succeeded" } },
      );
    } catch (error) {
      await AdminAuditEvent.updateOne(
        { _id: audit._id },
        {
          $set: {
            outcome: "failed",
            errorCode:
              error instanceof HttpError
                ? (error.code ?? `HTTP_${error.status}`)
                : "ADMIN_OPERATION_FAILED",
          },
        },
      );
      throw error;
    }
    res.json({ user: { id: target.id, status } });
  });
  router.post("/users/:userId/delete", async (req, res) => {
    emptyBody.parse(req.body ?? {});
    const userId = objectIdInput.parse(req.params.userId);
    if (userId === req.adminUser!.id)
      throw new HttpError(400, "You cannot delete your own admin account.");
    const target = await User.findById(userId);
    if (!target) throw new HttpError(404, "User not found.");
    if (target.role === "admin" && target.status === "active")
      await assertNotLastAdmin(target.id, config.adminEmails, "The last active admin cannot be deleted.");
    const operationId = randomBytes(12).toString("hex");
    const audit = await AdminAuditEvent.create({ action: "admin.user_deleted", actorUserId: req.adminUser!.id, targetType: "user", targetId: target.id, operationId, before: { role: target.role, status: target.status }, outcome: "pending" });
    try {
      await withAdminMutationLock(async () => {
        const current = await User.findById(userId);
        if (!current) throw new HttpError(404, "User not found.");
        if (current.id === req.adminUser!.id) throw new HttpError(400, "You cannot delete your own admin account.");
        if (current.role === "admin" && current.status === "active") await assertNotLastAdmin(current.id, config.adminEmails, "The last active admin cannot be deleted.");
        await User.deleteOne({ _id: current._id });
      });
      await AdminAuditEvent.updateOne({ _id: audit._id }, { $set: { outcome: "succeeded" } });
    } catch (error) {
      await AdminAuditEvent.updateOne({ _id: audit._id }, { $set: { outcome: "failed", errorCode: error instanceof HttpError ? (error.code ?? `HTTP_${error.status}`) : "ADMIN_OPERATION_FAILED" } });
      throw error;
    }
    res.json({ ok: true, deletedUserId: userId });
  });
  router.post("/users/:userId/role", async (req, res) => {
    const { role } = z
      .object({ role: z.enum(["admin", "user"]) })
      .strict()
      .parse(req.body);
    const action =
      role === "admin"
        ? "admin.admin_access_granted"
        : "admin.admin_access_revoked";
    const requested = await User.findById(req.params.userId).select("role");
    if (!requested) throw new HttpError(404, "User not found.");
    const audit = await AdminAuditEvent.create({
      action,
      actorUserId: req.adminUser!.id,
      targetType: "user",
      targetId: requested.id,
      operationId: randomBytes(12).toString("hex"),
      before: { role: requested.role },
      after: { role },
      outcome: "pending",
    });
    let target;
    try {
      ({ target } = await updateAdminRole(
        req.params.userId,
        role,
        req.adminUser!.id,
        config.adminEmails,
      ));
      await AdminAuditEvent.updateOne(
        { _id: audit._id },
        { $set: { outcome: "succeeded" } },
      );
    } catch (error) {
      await AdminAuditEvent.updateOne(
        { _id: audit._id },
        {
          $set: {
            outcome: "failed",
            errorCode:
              error instanceof HttpError
                ? (error.code ?? `HTTP_${error.status}`)
                : "ADMIN_OPERATION_FAILED",
          },
        },
      );
      throw error;
    }
    res.json({ user: { id: target.id, role } });
  });
  router.get("/meetings", async (req, res) => {
    const page = pageInput(req.query.page);
    const status = ["active", "ending", "ended"].includes(
      String(req.query.status),
    )
      ? (String(req.query.status) as "active" | "ending" | "ended")
      : undefined;
    const filter: { status?: "active" | "ending" | "ended" } = status
      ? { status }
      : {};
    const [items, total] = await Promise.all([
      Meeting.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean(),
      Meeting.countDocuments(filter),
    ]);
    const hostIds = [...new Set(items.map((m) => String(m.hostUserId)))];
    const hosts = await User.find({ _id: { $in: hostIds } })
      .select("displayName email")
      .lean();
    const hostMap = new Map(hosts.map((h) => [String(h._id), h]));
    const attendance = await attendanceByMeeting(items.map((m) => m.roomId));
    res.json({
      items: items.map((m) => ({
        ...m,
        host: hostMap.get(String(m.hostUserId)) ?? null,
        participantCount: attendance.get(m.roomId)!.intervalCount,
        attendance: attendance.get(m.roomId),
      })),
      page,
      pageSize,
      total,
      hasMore: page * pageSize < total,
    });
  });
  router.get("/meetings/:roomId", async (req, res) => {
    const meeting = await Meeting.findOne({ roomId: req.params.roomId }).lean();
    if (!meeting) throw new HttpError(404, "Meeting not found.");
    const [host, attendance] = await Promise.all([
      User.findById(meeting.hostUserId).select("displayName email").lean(),
      MeetingAttendance.find({ meetingId: meeting.roomId })
        .sort({ joinedAt: 1 })
        .lean(),
    ]);
    res.json({ meeting: { ...meeting, host }, attendance });
  });
  router.post("/meetings/:roomId/terminate", async (req, res) => {
    z.object({})
      .strict()
      .parse(req.body ?? {});
    const audit = await AdminAuditEvent.create({
      action: "admin.meeting_termination_requested",
      actorUserId: req.adminUser!.id,
      targetType: "meeting",
      targetId: req.params.roomId,
      outcome: "pending",
    });
    try {
      const result = await terminate(req.params.roomId, req.adminUser!.id);
      const outcomes =
        (result as { termination?: AdminMeetingTerminationError["outcomes"] })
          .termination ?? null;
      const outcome =
        outcomes?.recordingStop === "failed"
          ? "partially_succeeded"
          : "succeeded";
      const action =
        outcome === "partially_succeeded"
          ? "admin.meeting_termination_partial"
          : "admin.meeting_terminated";
      await AdminAuditEvent.updateOne(
        { _id: audit._id },
        { $set: { outcome, after: outcomes } },
      );
      await AdminAuditEvent.create({
        action,
        actorUserId: req.adminUser!.id,
        targetType: "meeting",
        targetId: req.params.roomId,
        operationId: String(audit._id),
        outcome,
        after: outcomes,
      });
      res.status(outcome === "partially_succeeded" ? 207 : 200).json(result);
    } catch (error) {
      const outcomes =
        error instanceof AdminMeetingTerminationError ? error.outcomes : null;
      const errorCode =
        error instanceof AdminMeetingTerminationError
          ? error.code
          : error instanceof HttpError
            ? error.code
            : "MEETING_TERMINATION_FAILED";
      await AdminAuditEvent.updateOne(
        { _id: audit._id },
        { $set: { outcome: "failed", after: outcomes, errorCode } },
      );
      await AdminAuditEvent.create({
        action: "admin.meeting_termination_failed",
        actorUserId: req.adminUser!.id,
        targetType: "meeting",
        targetId: req.params.roomId,
        operationId: String(audit._id),
        outcome: "failed",
        after: outcomes,
        errorCode,
      });
      throw error;
    }
  });
  router.post("/meetings/:roomId/delete", async (req, res) => {
    emptyBody.parse(req.body ?? {});
    const roomId = z.string().min(1).max(200).parse(req.params.roomId);
    const meeting = await Meeting.findOne({ roomId });
    if (!meeting) throw new HttpError(404, "Meeting not found.");
    if (meeting.status === "active" || meeting.status === "ending")
      throw new HttpError(409, "Terminate the active meeting before deleting it.");
    if (await RecordingCopy.exists({ roomId, open: true }))
      throw new HttpError(409, "Wait for recording finalization before deleting the meeting.");
    const operationId = randomBytes(12).toString("hex");
    const audit = await AdminAuditEvent.create({ action: "admin.meeting_deleted", actorUserId: req.adminUser!.id, targetType: "meeting", targetId: roomId, operationId, outcome: "pending" });
    try {
      await withAdminMutationLock(async () => {
        const current = await Meeting.findOne({ roomId });
        if (!current) throw new HttpError(404, "Meeting not found.");
        if (current.status === "active" || current.status === "ending") throw new HttpError(409, "Terminate the active meeting before deleting it.");
        if (await RecordingCopy.exists({ roomId, open: true })) throw new HttpError(409, "Wait for recording finalization before deleting the meeting.");
        await Promise.all([
          MeetingAttendance.deleteMany({ meetingId: roomId }),
          MeetingAttendanceEvent.deleteMany({ meetingId: roomId }),
          JoinRequestCopy.deleteMany({ meetingId: roomId }),
          ConversationEventCopy.deleteMany({ meetingId: roomId }),
        ]);
        await Meeting.deleteOne({ _id: current._id });
      });
      await AdminAuditEvent.updateOne({ _id: audit._id }, { $set: { outcome: "succeeded" } });
    } catch (error) {
      await AdminAuditEvent.updateOne({ _id: audit._id }, { $set: { outcome: "failed", errorCode: error instanceof HttpError ? (error.code ?? `HTTP_${error.status}`) : "ADMIN_OPERATION_FAILED" } });
      throw error;
    }
    res.json({ ok: true, roomId });
  });
  router.get("/participants", async (req, res) => {
    const page = pageInput(req.query.page),
      meetingId =
        typeof req.query.meetingId === "string"
          ? req.query.meetingId
          : undefined;
    const filter = meetingId ? { meetingId } : {};
    const [rows, total] = await Promise.all([
      MeetingAttendance.find(filter)
        .sort({ joinedAt: -1, _id: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean(),
      MeetingAttendance.countDocuments(filter),
    ]);
    res.json({
      items: rows,
      page,
      pageSize,
      total,
      hasMore: page * pageSize < total,
    });
  });
  router.post("/participants/:id/delete", async (req, res) => {
    emptyBody.parse(req.body ?? {});
    const id = objectIdInput.parse(req.params.id);
    const row = await MeetingAttendance.findById(id);
    if (!row) throw new HttpError(404, "Participant record not found.");
    await MeetingAttendance.deleteOne({ _id: id });
    await AdminAuditEvent.create({ action: "admin.attendance_deleted", actorUserId: req.adminUser!.id, targetType: "attendance", targetId: id, outcome: "succeeded" });
    res.json({ ok: true, deletedId: id });
  });
  router.get("/recordings", async (req, res) => {
    const page = pageInput(req.query.page);
    const [items, total] = await Promise.all([
      RecordingCopy.find({ deletedAt: null })
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean(),
      RecordingCopy.countDocuments({ deletedAt: null }),
    ]);
    res.json({
      items: items.map((r) => ({
        id: String(r._id),
        roomId: r.roomId,
        ownerId: r.hostUserId,
        title: r.title,
        status: r.status,
        startedAt: r.startedAt,
        durationSeconds: r.durationSeconds,
        sizeBytes: r.sizeBytes,
      })),
      page,
      pageSize,
      total,
      hasMore: page * pageSize < total,
    });
  });
  router.post("/recordings/:id/access", async (req, res) => {
    const { download } = z.object({ download: z.boolean().default(false) }).strict().parse(req.body ?? {});
    const id = objectIdInput.parse(req.params.id);
    const row = await RecordingCopy.findOne({ _id: id, status: "completed", deletedAt: null, deleting: false });
    if (!row) throw new HttpError(404, "Completed recording not found.");
    const operationId = randomBytes(12).toString("hex");
    const audit = await AdminAuditEvent.create({ action: "admin.recording_accessed", actorUserId: req.adminUser!.id, targetType: "recording", targetId: id, operationId, after: { download }, outcome: "pending" });
    try {
      const url = await recordings.accessUrl(row, download);
      await AdminAuditEvent.updateOne({ _id: audit._id }, { $set: { outcome: "succeeded" } });
      res.json({ url, expiresIn: 300 });
    } catch (error) {
      await AdminAuditEvent.updateOne({ _id: audit._id }, { $set: { outcome: "failed", errorCode: error instanceof HttpError ? (error.code ?? `HTTP_${error.status}`) : "RECORDING_ACCESS_FAILED" } });
      throw error;
    }
  });
  router.post("/recordings/:id/delete", async (req, res) => {
    z.object({})
      .strict()
      .parse(req.body ?? {});
    const row = await RecordingCopy.findById(req.params.id);
    if (!row || row.deletedAt) throw new HttpError(404, "Recording not found.");
    if (row.open)
      throw new HttpError(
        409,
        "Wait for provider completion before deleting a recording.",
      );
    const operationId = randomBytes(12).toString("hex");
    await AdminAuditEvent.create({
      action: "admin.recording_delete_requested",
      actorUserId: req.adminUser!.id,
      targetType: "recording",
      targetId: String(row._id),
      operationId,
      outcome: "pending",
    });
    try {
      await recordings.deleteRecording(row);
      await AdminAuditEvent.create({
        action: "admin.recording_deleted",
        actorUserId: req.adminUser!.id,
        targetType: "recording",
        targetId: String(row._id),
        operationId,
        outcome: "succeeded",
      });
      res.json({ ok: true });
    } catch (error) {
      await AdminAuditEvent.create({
        action: "admin.recording_delete_failed",
        actorUserId: req.adminUser!.id,
        targetType: "recording",
        targetId: String(row._id),
        operationId,
        outcome: "failed",
        errorCode: "STORAGE_FAILURE",
      });
      throw error;
    }
  });
  router.get("/activity", async (req, res) => {
    const page = pageInput(req.query.page);
    const [items, total] = await Promise.all([
      AdminAuditEvent.find()
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean(),
      AdminAuditEvent.countDocuments(),
    ]);
    res.json({
      items,
      page,
      pageSize,
      total,
      hasMore: page * pageSize < total,
    });
  });
  router.post("/settings/password", async (req, res) => {
    const input = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(8).max(128), confirmPassword: z.string().min(8).max(128) }).strict().parse(req.body);
    if (input.newPassword !== input.confirmPassword) throw new HttpError(400, "New passwords do not match.");
    if (input.newPassword === input.currentPassword) throw new HttpError(400, "New password must be different from the current password.");
    const admin = await User.findById(req.adminUser!.id).select("+passwordHash");
    if (!admin || !(await verifyPassword(input.currentPassword, admin.passwordHash ?? undefined))) throw new HttpError(400, "Current password is incorrect.");
    admin.passwordHash = await hashPassword(input.newPassword);
    await admin.save();
    await AdminAuditEvent.create({ action: "admin.password_changed", actorUserId: admin.id, targetType: "user", targetId: admin.id, outcome: "succeeded" });
    res.json({ ok: true });
  });
  router.get("/settings", async (_req, res) => {
    const admins = await User.find({ role: "admin", status: "active" })
      .select("displayName email createdAt")
      .lean();
    const signedIn = await User.findById(_req.adminUser!.id).select("+passwordHash");
    res.json({
      adminEmails: config.adminEmails,
      admins,
      bootstrapConfigured: !!config.adminBootstrap,
      hasLocalPassword: Boolean(signedIn?.passwordHash),
    });
  });
  return router;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
async function assertNotLastAdmin(userId: string, allowlist: string[], message = "The last active admin cannot be disabled.") {
  const count = await User.countDocuments({
    _id: { $ne: userId },
    role: "admin",
    status: "active",
    email: { $in: allowlist },
  });
  if (!count)
    throw new HttpError(409, message);
}
