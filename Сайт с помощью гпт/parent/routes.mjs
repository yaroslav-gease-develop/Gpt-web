import { randomBytes } from "node:crypto";
import express from "express";
import { matchesParentPassword, normalizeParentLogin, sessionDigest } from "./accounts.mjs";

const sessionCookie = "yta_parent_session";
const sessionMinutes = 12 * 60;
const cookieOptions = { httpOnly: true, sameSite: "strict", path: "/api/parent" };
const loginWindow = 15 * 60 * 1000;
const maxFailedAttempts = 8;
const selectChild = `
  SELECT s.id, s.first_name AS "firstName", s.last_name AS "lastName",
         s.grade
  FROM parent_accounts AS account
  LEFT JOIN student_parents AS link
    ON link.parent_id = account.parent_id AND ($2::integer IS NULL OR link.student_id = $2)
  LEFT JOIN students AS s ON s.id = link.student_id
  WHERE account.session_digest = $1 AND account.session_expires_at > NOW()
`;

function readSession(request) {
  const cookie = (request.get("cookie") ?? "").split(";")
    .map(part => part.trim())
    .find(part => part.startsWith(sessionCookie + "="));
  const value = cookie?.slice(sessionCookie.length + 1);
  return /^[a-f0-9]{64}$/.test(value) ? sessionDigest(value) : null;
}

function fromSameOrigin(request, secure) {
  const protocol = secure ? "https" : request.protocol;
  return request.get("origin") === protocol + "://" + request.get("host");
}

export function parentRouter({ query, secure }) {
  const router = express.Router();
  const options = { ...cookieOptions, secure };
  const failed = new Map();
  const wrap = handler => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);

  router.use((_request, response, next) => {
    response.set("Cache-Control", "private, no-store");
    next();
  });

  router.post("/session", wrap(async (request, response) => {
    if (!fromSameOrigin(request, secure) || !request.is("application/json")) {
      response.status(403).json({ message: "Запрос отклонён." });
      return;
    }
    const login = normalizeParentLogin(request.body?.login);
    const password = request.body?.password;
    if (!login || login.length > 200 || typeof password !== "string" || !password || password.length > 256) {
      response.status(400).json({ message: "Введите логин и пароль." });
      return;
    }

    const now = Date.now();
    for (const [key, state] of failed) {
      if (state.until <= now) failed.delete(key);
    }
    let attempts = failed.get(login);
    if (!attempts) {
      if (failed.size >= 1000) failed.delete(failed.keys().next().value);
      attempts = { remaining: maxFailedAttempts, until: now + loginWindow };
      failed.set(login, attempts);
    }
    if (!attempts.remaining) {
      response.set("Retry-After", String(Math.ceil((attempts.until - now) / 1000)));
      response.status(429).json({ message: "Слишком много попыток. Попробуйте позже." });
      return;
    }
    attempts.remaining--;

    const { rows: [account] } = await query(
      "SELECT parent_id, password_hash FROM parent_accounts WHERE login = $1",
      [login],
    );
    if (!await matchesParentPassword(password, account?.password_hash)) {
      response.status(401).json({ message: "Проверьте логин и пароль." });
      return;
    }
    failed.delete(login);
    const token = randomBytes(32).toString("hex");
    const { rowCount } = await query(
      `UPDATE parent_accounts SET session_digest = $1,
         session_expires_at = NOW() + $2 * INTERVAL '1 minute'
       WHERE parent_id = $3 AND password_hash = $4`,
      [sessionDigest(token), sessionMinutes, account.parent_id, account.password_hash],
    );
    if (rowCount !== 1) {
      response.status(401).json({ message: "Проверьте логин и пароль." });
      return;
    }
    response.cookie(sessionCookie, token, { ...options, maxAge: sessionMinutes * 60 * 1000 });
    response.status(204).end();
  }));

  router.delete("/session", wrap(async (request, response) => {
    if (!fromSameOrigin(request, secure)) {
      response.status(403).json({ message: "Запрос отклонён." });
      return;
    }
    const digest = readSession(request);
    if (digest) {
      await query(
        "UPDATE parent_accounts SET session_digest = NULL, session_expires_at = NULL WHERE session_digest = $1",
        [digest],
      );
    }
    response.clearCookie(sessionCookie, options);
    response.status(204).end();
  }));

  router.get("/children", wrap(async (request, response) => {
    const digest = readSession(request);
    const rows = digest ? (await query(selectChild + " ORDER BY s.last_name, s.first_name, s.grade, s.id", [digest, null])).rows : [];
    if (!rows.length) {
      response.status(401).json({ message: "Войдите в кабинет родителя." });
      return;
    }
    response.json({ children: rows.filter(child => child.id !== null) });
  }));

  router.get("/children/:id", wrap(async (request, response) => {
    const digest = readSession(request);
    if (!digest) {
      response.status(401).json({ message: "Войдите в кабинет родителя." });
      return;
    }
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
      response.status(404).json({ message: "Профиль ребёнка недоступен." });
      return;
    }
    const { rows: [child] } = await query(selectChild, [digest, id]);
    if (!child) {
      response.status(401).json({ message: "Войдите в кабинет родителя." });
    } else if (child.id === null) {
      response.status(404).json({ message: "Профиль ребёнка недоступен." });
    } else {
      response.json({ child });
    }
  }));

  router.use((error, _request, response, _next) => {
    console.error("Parent API operation failed:", error.code ?? "unknown");
    response.status(500).json({ message: "Кабинет временно недоступен. Попробуйте ещё раз." });
  });
  return router;
}
