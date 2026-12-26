import { SignJWT } from "jose";
import { config } from "../config";
const secret = new TextEncoder().encode(config.jwtSecret);
export async function signToken(id: string, role: string) {
  return new SignJWT({ role }).setProtectedHeader({ alg: "HS256" }).setSubject(id).setIssuedAt().setExpirationTime("7d").sign(secret);
}