import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { networkInterfaces, userInfo } from "node:os";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const COOKIE_NAME = "swarm_session";
const PROOF_HEADER = "x-swarm-session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 32;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 60_000;
const LOCKOUT_MS = 30_000;
const MAX_FAILURE_KEYS = 256;
const MAX_INFLIGHT_PER_IP = 1;
const MAX_INFLIGHT_TOTAL = 4;

const sha256 = value => createHash("sha256").update(value).digest();
const sha256Hex = value => createHash("sha256").update(value).digest("hex");

export function lanAddresses(interfaces = networkInterfaces()) {
  return Object.entries(interfaces).flatMap(([name, entries]) =>
    (entries ?? [])
      .filter(entry => entry.family === "IPv4" && !entry.internal &&
        /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(entry.address))
      .map(entry => ({ name, address: entry.address })));
}

export function selectLanHost(address, interfaces = networkInterfaces()) {
  const candidates = lanAddresses(interfaces);
  if (address) {
    if (candidates.some(candidate => candidate.address === address)) return address;
    const choices = candidates.map(candidate => `${candidate.address} (${candidate.name})`).join(", ");
    throw new Error(choices
      ? `LAN address ${address} is not a local private IPv4 interface. Available: ${choices}`
      : "No private LAN IPv4 address is available.");
  }
  if (candidates.length === 1) return candidates[0].address;
  if (!candidates.length) throw new Error("No private LAN IPv4 address is available.");
  const choices = candidates.map(candidate => `${candidate.address} (${candidate.name})`).join(", ");
  throw new Error(`Select a local LAN address with --lan-ip. Available: ${choices}`);
}

export function validateCredentials(username, password) {
  if (typeof username !== "string") throw new Error("LAN username is required.");
  const cleanUser = username.trim();
  if (!cleanUser || cleanUser.length > 128 || /[\x00-\x1f\x7f]/.test(cleanUser))
    throw new Error("LAN username must be 1 to 128 characters without control characters.");
  if (typeof password !== "string" || !password.length || password.length > 512 || /[\r\n\0]/.test(password))
    throw new Error("LAN password must be 1 to 512 characters without line breaks.");
  return { username: cleanUser, password };
}

function defaultSystemUsername() {
  try {
    const name = userInfo().username?.trim();
    return name && name.length <= 128 && !/[\x00-\x1f\x7f]/.test(name) ? name : "";
  } catch { return ""; }
}

function promptVisible(prompt, stdin, stderr) {
  return new Promise((resolve, reject) => {
    stdin.setRawMode?.(false);
    stderr.write(prompt);
    const rl = createInterface({ input: stdin, terminal: false });
    let settled = false;
    rl.once("line", line => {
      settled = true;
      rl.close();
      stdin.pause();
      resolve(line);
    });
    rl.once("close", () => {
      if (settled) return;
      settled = true;
      stdin.pause();
      reject(new Error("LAN launch cancelled."));
    });
    rl.once("error", error => {
      if (settled) return;
      settled = true;
      rl.close();
      stdin.pause();
      reject(error);
    });
  });
}

function promptHidden(prompt, stdin, stderr) {
  return new Promise((resolve, reject) => {
    stderr.write(prompt);
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode?.(true);
    stdin.resume();
    const decoder = new StringDecoder("utf8");
    const chars = [];
    let finished = false;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
    };
    const onEnd = () => {
      cleanup();
      stderr.write("\n");
      reject(new Error("LAN launch cancelled."));
    };
    const onError = error => {
      cleanup();
      stderr.write("\n");
      reject(error);
    };
    const onData = chunk => {
      const raw = typeof chunk === "string" ? chunk : decoder.write(chunk);
      const text = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g, "");
      for (const ch of text) {
        if (ch === "\r" || ch === "\n") {
          const trailing = decoder.end();
          for (const extra of trailing) if (extra >= "\x20" && extra !== "\x7f") chars.push(extra);
          cleanup();
          stderr.write("\n");
          resolve(chars.join(""));
          return;
        }
        if (ch === "\x03" || ch === "\x04") {
          cleanup();
          stderr.write("\n");
          reject(new Error("LAN launch cancelled."));
          return;
        }
        if (ch === "\x7f" || ch === "\b") {
          chars.pop();
          continue;
        }
        if (ch < "\x20") continue;
        chars.push(ch);
      }
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
  });
}

export async function resolveLanCredentials({
  username,
  env = process.env,
  stdin = process.stdin,
  stderr = process.stderr,
  defaultUsername = defaultSystemUsername(),
} = {}) {
  let resolvedUser = username ?? env.OPENCODE_SWARMS_WEB_USER;
  let resolvedPassword = env.OPENCODE_SWARMS_WEB_PASSWORD;
  const interactive = Boolean(stdin?.isTTY && stderr?.isTTY);
  if ((resolvedUser === undefined || resolvedPassword === undefined) && !interactive) {
    throw new Error(
      "LAN mode requires credentials. Run in an interactive terminal or set OPENCODE_SWARMS_WEB_USER and OPENCODE_SWARMS_WEB_PASSWORD."
    );
  }
  if (resolvedUser === undefined) {
    const prompt = defaultUsername ? `LAN username (${defaultUsername}): ` : "LAN username: ";
    const entered = (await promptVisible(prompt, stdin, stderr)).trim();
    resolvedUser = entered || defaultUsername;
  }
  if (resolvedPassword === undefined) {
    resolvedPassword = await promptHidden("LAN password: ", stdin, stderr);
  }
  return validateCredentials(resolvedUser, resolvedPassword);
}

function cookieValue(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

export function createAuth(credentials, { now = () => Date.now(), deriveKey = scryptAsync } = {}) {
  const { username, password } = validateCredentials(credentials.username, credentials.password);
  const salt = randomBytes(16);
  const usernameDigest = sha256(username);
  const passwordHash = scryptSync(password, salt, 32);
  const sessions = new Map();
  const failures = new Map();
  const inFlightByIp = new Map();
  let inFlightTotal = 0;

  function pruneSessions(onEvict) {
    const current = now();
    for (const [key, entry] of sessions) {
      if (entry.expiresAt <= current) {
        sessions.delete(key);
        onEvict?.(key);
      }
    }
  }

  function pruneFailures() {
    const current = now();
    for (const [ip, record] of failures) {
      if (record.lockedUntil <= current && record.resetAt <= current) failures.delete(ip);
    }
  }

  function cookieSession(req) {
    const token = cookieValue(req.headers.cookie, COOKIE_NAME);
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
    const key = sha256Hex(token);
    const entry = sessions.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      sessions.delete(key);
      return null;
    }
    return { key, entry };
  }

  function sessionFor(req) {
    const found = cookieSession(req);
    if (!found) return null;
    const proof = req.headers[PROOF_HEADER];
    if (typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) return null;
    return timingSafeEqual(found.entry.proofHash, sha256(proof)) ? found.key : null;
  }

  function isActive(sessionKey) {
    if (!sessionKey) return false;
    const entry = sessions.get(sessionKey);
    if (!entry) return false;
    if (entry.expiresAt <= now()) {
      sessions.delete(sessionKey);
      return false;
    }
    return true;
  }

  async function login(req, candidateUser, candidatePass, onEvict) {
    pruneFailures();
    const current = now();
    const ip = req.socket?.remoteAddress || "unknown";
    const existing = failures.get(ip);
    if (existing && existing.lockedUntil > current) {
      const retryAfter = Math.max(1, Math.ceil((existing.lockedUntil - current) / 1000));
      return {
        ok: false,
        status: 429,
        retryAfter,
        message: "Too many failed sign-in attempts. Wait before trying again.",
      };
    }
    if (typeof candidateUser !== "string" || typeof candidatePass !== "string" ||
        !candidateUser.trim() || !candidatePass.length ||
        candidateUser.length > 128 || candidatePass.length > 512 || /[\r\n\0]/.test(candidatePass)) {
      return { ok: false, status: 400, message: "Enter a username and password." };
    }
    const ipInFlight = inFlightByIp.get(ip) ?? 0;
    if (ipInFlight >= MAX_INFLIGHT_PER_IP || inFlightTotal >= MAX_INFLIGHT_TOTAL) {
      return {
        ok: false,
        status: 429,
        retryAfter: 1,
        message: "Too many sign-in attempts in progress. Wait a moment and try again.",
      };
    }
    inFlightTotal++;
    inFlightByIp.set(ip, ipInFlight + 1);
    let candidateHash;
    try {
      candidateHash = await deriveKey(candidatePass, salt, 32);
    } finally {
      inFlightTotal--;
      const remaining = (inFlightByIp.get(ip) ?? 1) - 1;
      if (remaining > 0) inFlightByIp.set(ip, remaining);
      else inFlightByIp.delete(ip);
    }
    const userOk = timingSafeEqual(usernameDigest, sha256(candidateUser.trim()));
    const passOk = timingSafeEqual(passwordHash, candidateHash);
    const nowAfter = now();
    const latest = failures.get(ip);
    if (latest && latest.lockedUntil > nowAfter) {
      const retryAfter = Math.max(1, Math.ceil((latest.lockedUntil - nowAfter) / 1000));
      return {
        ok: false,
        status: 429,
        retryAfter,
        message: "Too many failed sign-in attempts. Wait before trying again.",
      };
    }
    if (!(userOk & passOk)) {
      const record = latest && latest.resetAt > nowAfter
        ? { ...latest, count: latest.count + 1 }
        : { count: 1, resetAt: nowAfter + FAILURE_WINDOW_MS, lockedUntil: 0 };
      if (record.count >= MAX_FAILURES) {
        record.count = 0;
        record.lockedUntil = nowAfter + LOCKOUT_MS;
        record.resetAt = record.lockedUntil;
      }
      if (!failures.has(ip) && failures.size >= MAX_FAILURE_KEYS) {
        failures.delete(failures.keys().next().value);
      }
      failures.set(ip, record);
      return { ok: false, status: 401, message: "Invalid username or password." };
    }
    failures.delete(ip);
    const previous = sessionFor(req);
    if (previous) {
      sessions.delete(previous);
      onEvict?.(previous);
    }
    pruneSessions(onEvict);
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
      onEvict?.(oldest);
    }
    const token = randomBytes(32).toString("hex");
    const proof = randomBytes(32).toString("hex");
    const key = sha256Hex(token);
    const issued = now();
    sessions.set(key, { createdAt: issued, expiresAt: issued + SESSION_TTL_MS, proofHash: sha256(proof) });
    return {
      ok: true,
      status: 200,
      cookie: `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`,
      proof,
      username,
    };
  }

  function logout(req, onEvict) {
    const clearCookie = `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
    const key = sessionFor(req);
    if (key) {
      sessions.delete(key);
      onEvict?.(key);
      return { ok: true, status: 200, cookie: clearCookie };
    }
    if (cookieSession(req)) {
      return { ok: false, status: 401, message: "Sign in required." };
    }
    return { ok: true, status: 200, cookie: clearCookie };
  }

  return { username, sessionFor, isActive, login, logout };
}
