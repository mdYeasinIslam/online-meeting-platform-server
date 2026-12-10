import { randomBytes } from "node:crypto";
import type { Request, RequestHandler } from "express";
import { User, publicUser } from "../user/user.model.js";
import { HttpError } from "../../shared/errors.js";
import type { AppConfig } from "../../config/env.js";
import { saveSession } from "./session.js";

export async function establishAdminSession(req: Request, userId: string) {
  await new Promise<void>((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
  req.session.adminUserId = userId;
  req.session.csrfToken = randomBytes(32).toString("hex");
  await saveSession(req);
}

export function requireAdmin(config: AppConfig): RequestHandler {
  return async (req, _res, next) => {
    const userId = req.session.adminUserId;
    if (!userId) throw new HttpError(401, "Admin sign-in required.");
    const user = await User.findById(userId);
    if (!user || user.status !== "active" || user.role !== "admin" || !config.adminEmails.includes(user.email.toLowerCase()))
      throw new HttpError(403, "This account is not authorized for the Admin Dashboard.");
    req.adminUser = publicUser(user);
    next();
  };
}
