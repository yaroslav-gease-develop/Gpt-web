import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

export const normalizeParentLogin = value => String(value ?? "").trim().toLowerCase();
export const sessionDigest = token => createHash("sha256").update(token).digest("hex");
const derive = promisify(scrypt);
const hashLength = 64;
const dummySalt = randomBytes(16).toString("hex");

export async function makeParentPasswordHash(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = await derive(password, salt, hashLength);
  return salt + ":" + derived.toString("hex");
}

export async function matchesParentPassword(password, hash) {
  const [salt, expected] = typeof hash === "string" ? hash.split(":") : [];
  const usable = /^[a-f0-9]{32}$/.test(salt) && /^[a-f0-9]{128}$/.test(expected);
  const derived = await derive(password, usable ? salt : dummySalt, hashLength);
  return usable && timingSafeEqual(derived, Buffer.from(expected, "hex"));
}
