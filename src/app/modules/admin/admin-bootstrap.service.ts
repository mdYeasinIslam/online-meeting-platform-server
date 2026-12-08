import { HttpError } from "../../shared/errors.js";
import type { AppConfig } from "../../config/env.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { User } from "../user/user.model.js";
import { randomUUID } from "node:crypto";
import { AdminOperationLock } from "./admin-operation-lock.model.js";
import { AdminAuditEvent } from "./admin-audit.model.js";

/** Additive and repeatable. Existing credentials are never silently replaced. */
export async function bootstrapAdmin(config: AppConfig) {
  await User.updateMany(
    { role: { $exists: false } },
    { $set: { role: "user" } },
  );
  await User.updateMany(
    { status: { $exists: false } },
    { $set: { status: "active" } },
  );
  const bootstrap = config.adminBootstrap;
  if (!bootstrap) return;
  const email = bootstrap.email.toLowerCase();
  if (!config.adminEmails.includes(email))
    throw new Error("Bootstrap email must be in ADMIN_EMAILS.");
  let user = await User.findOne({ email }).select("+passwordHash +googleId");
  if (!user) {
    try {
      const created = await User.create({
        email,
        displayName: "Platform Administrator",
        passwordHash: await hashPassword(bootstrap.password),
        role: "admin",
        status: "active",
      });
      await AdminAuditEvent.create({
        action: "system.admin_bootstrap_created",
        actorUserId: "system:bootstrap",
        targetType: "user",
        targetId: created.id,
        before: null,
        after: { role: "admin", status: "active" },
        outcome: "succeeded",
      });
      return;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      // Another server instance may have provisioned this unique email first.
      user = await User.findOne({ email }).select("+passwordHash +googleId");
      if (!user) throw error;
    }
  }
  if (user.role === "admin") {
    if (user.status !== "active")
      throw new Error(
        "The configured bootstrap admin exists but is disabled; no account was changed.",
      );
    return;
  }
  if (user.passwordHash) {
    if (!(await verifyPassword(bootstrap.password, user.passwordHash)))
      throw new Error(
        "The configured bootstrap account already exists with different credentials; no account was changed.",
      );
  } else if (!user.googleId) {
    throw new Error(
      "The configured bootstrap account has no verifiable password or Google identity; no account was changed.",
    );
  } else {
    user.passwordHash = await hashPassword(bootstrap.password);
  }
  user.role = "admin";
  await user.save();
  await AdminAuditEvent.create({
    action: "system.admin_bootstrap_promoted",
    actorUserId: "system:bootstrap",
    targetType: "user",
    targetId: user.id,
    before: { role: "user" },
    after: { role: "admin", status: user.status },
    outcome: "succeeded",
  });
}

export async function updateAdminRole(
  targetId: string,
  role: "admin" | "user",
  actorId: string,
  allowlist: string[],
) {
  return withAdminMutationLock(async () => {
    const target = await User.findById(targetId).select(
      "+googleId +passwordHash",
    );
    if (!target) throw new HttpError(404, "User not found.");
    if (targetId === actorId && role !== target.role)
      throw new HttpError(409, "You cannot change your own admin access.");
    if (role === "admin" && !allowlist.includes(target.email.toLowerCase()))
      throw new HttpError(403, "This email is not in the admin allowlist.");
    if (role === "admin" && !target.googleId)
      throw new HttpError(
        409,
        "Only an account with a verified Google identity can receive additional admin access.",
      );
    if (target.role === "admin" && role === "user") {
      const admins = await User.countDocuments({
        role: "admin",
        status: "active",
        email: { $in: allowlist },
      });
      if (admins <= 1)
        throw new HttpError(409, "The last active admin cannot be demoted.");
    }
    const previousRole = target.role;
    target.role = role;
    await target.save();
    return { target, previousRole };
  });
}

export async function withAdminMutationLock<T>(
  action: () => Promise<T>,
): Promise<T> {
  const owner = randomUUID(),
    deadline = Date.now() + 5000,
    key = "last-admin";
  while (Date.now() < deadline) {
    try {
      const lock = await AdminOperationLock.findOneAndUpdate(
        { key, $or: [{ owner: null }, { expiresAt: { $lte: new Date() } }] },
        {
          $set: { owner, expiresAt: new Date(Date.now() + 30_000) },
          $setOnInsert: { key },
        },
        { upsert: true, new: true },
      );
      if (lock?.owner === owner) {
        try {
          return await action();
        } finally {
          await AdminOperationLock.updateOne(
            { key, owner },
            { $set: { owner: null, expiresAt: new Date(0) } },
          );
        }
      }
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new HttpError(503, "Admin account changes are busy. Retry shortly.");
}
