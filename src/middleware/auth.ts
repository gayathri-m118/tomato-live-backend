import { Request, Response, NextFunction } from "express";
import { jwtVerify } from "jose";
import { config } from "../config";
import { AuthUser, Role } from "../types";
declare global { namespace Express { interface Request { user?: AuthUser; rawBody?: Buffer; } } }
const secret = new TextEncoder().encode(config.jwtSecret);
export async function authenticate(req: Request, res: Response, next: NextFunction) {
  try {
    const header = req.header("authorization");
    if (!header?.startsWith("Bearer ")) return res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Bearer token required" } });
    const { payload } = await jwtVerify(header.slice(7), secret);
    if (!payload.sub || typeof payload.role !== "string") throw new Error("Invalid token");
    req.user = { id: payload.sub, role: payload.role as Role };
    next();
  } catch { res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Invalid or expired token" } }); }
}
export function allow(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) return res.status(403).json({ error: { code: "FORBIDDEN", message: "Role not permitted" } });
    next();
  };
}