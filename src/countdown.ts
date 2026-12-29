/**
 * Countdowns shared with other programs as one small JSON file each (format countdown.v1):
 * https://github.com/open201miles/201miles-scheduler/blob/main/docs/countdown.md
 *
 * No service runs: remaining time is always the stored end time minus now.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse } from "node:path";

const SCHEMA = "countdown.v1";
const MAX_FILE_BYTES = 4096;
const MAX_MS = 366 * 24 * 60 * 60 * 1000;
const KEEP_EXPIRED_MS = 24 * 60 * 60 * 1000;

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INSTANT = /^2\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DURATION = /^(?:(\d{1,9})h)?(?:(\d{1,9})m)?(?:(\d{1,9})s?)?$/;
const CLOCK = /^\d{1,9}(?::[0-5]\d){1,2}$/;
const UNPRINTABLE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Cs}]/u;

export type CountdownErrorCode =
  | "unknown" | "unreadable" | "fixed" | "state" | "duration" | "text" | "folder" | "idNeeded";

export class CountdownError extends Error {
  constructor(readonly code: CountdownErrorCode, readonly subject = "") {
    super(`${code} ${subject}`.trim());
  }
}

export interface Countdown {
  id: string;
  name: string;
  owner: string;
  fixed: boolean;
  ends_at: string | null;
  remaining_ms: number | null;
}

export type CountdownState = "running" | "paused" | "expired";

export function leftMs(item: Countdown, now: number): number {
  return item.ends_at === null ? item.remaining_ms ?? 0 : Math.max(0, Date.parse(item.ends_at) - now);
}

export function stateOf(item: Countdown, now: number): CountdownState {
  if (item.ends_at === null) return "paused";
  return leftMs(item, now) > 0 ? "running" : "expired";
}

/** Remaining time as m:ss or h:mm:ss, rounded down so it never promises too much. */
export function clock(milliseconds: number): string {
  const total = Math.floor(milliseconds / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** Milliseconds from 90, 90s, 5m, 1h30m, 5:00 or 1:30:00. */
export function parseDuration(text: string): number {
  const value = text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "").toLowerCase();
  let seconds = 0;
  if (CLOCK.test(value)) {
    seconds = value.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  } else {
    const [, h, m, s] = DURATION.exec(value) ?? [];
    seconds = Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
  }
  const milliseconds = seconds * 1000;
  if (milliseconds <= 0 || milliseconds > MAX_MS) throw new CountdownError("duration", text);
  return milliseconds;
}

/** Read one file strictly; unknown extra fields are ignored. */
export function decode(raw: Uint8Array): Countdown {
  const unreadable = new CountdownError("unreadable");
  if (raw.length > MAX_FILE_BYTES) throw unreadable;
  let data: Record<string, unknown> | null;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
  } catch {
    throw unreadable;
  }
  if (typeof data !== "object" || data === null || data.schema !== SCHEMA) throw unreadable;
  const { id, name, owner, fixed, ends_at, remaining_ms } = data;
  if (typeof id !== "string" || !ID.test(id) || typeof fixed !== "boolean") throw unreadable;
  if (!isLabel(name) || !name || !isLabel(owner)) throw unreadable;
  if (isInstant(ends_at) && remaining_ms === null) {
    return { id, name, owner, fixed, ends_at, remaining_ms };
  }
  if (ends_at === null && Number.isInteger(remaining_ms)
    && (remaining_ms as number) >= 0 && (remaining_ms as number) <= MAX_MS) {
    return { id, name, owner, fixed, ends_at, remaining_ms: remaining_ms as number };
  }
  throw unreadable;
}

/**
 * The countdowns of one server process: the one it was started with (COUNTDOWN_ID) and those
 * started through it. Others can be listed, but are never shown unasked.
 */
export class CountdownSession {
  private started: string[] = [];

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  /** The limit of the run this server belongs to, set by the program that started it. */
  isLimit(id: string): boolean {
    return id === this.env.COUNTDOWN_ID;
  }

  isOwn(id: string): boolean {
    return this.isLimit(id) || this.started.includes(id);
  }

  /** Never throws: a countdown is only information and must not break the tool that shows it. */
  async own(): Promise<Countdown[]> {
    const ids = new Set([this.env.COUNTDOWN_ID, ...this.started]);
    let timer: NodeJS.Timeout | undefined;
    const tooSlow = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), OWN_LIMIT_MS); });
    const found = await Promise.all([...ids].map(async (id) => {
      try {
        return id ? await Promise.race([this.load(id), tooSlow]) : null;
      } catch {
        return null;
      }
    }));
    clearTimeout(timer);
    return found.filter((item) => item !== null);
  }

  async start(name: string, durationMs: number, owner = "", now = Date.now()): Promise<Countdown> {
    if (!isLabel(name) || !name || !isLabel(owner)) throw new CountdownError("text");
    await this.removeOld(now);
    const created: Countdown = {
      id: randomBytes(8).toString("hex"), name, owner, fixed: false,
      ends_at: new Date(now + durationMs).toISOString(), remaining_ms: null,
    };
    await this.write(created);
    this.started.push(created.id);
    return created;
  }

  async load(id: string): Promise<Countdown> {
    const path = this.path(id);
    try {
      const file = await retry(READ_PATIENCE_MS, () => open(path, "r"));
      try {
        const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const found = decode(buffer.subarray(0, bytesRead));
        if (found.id === id) return found;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw new CountdownError("unknown", id);
    }
    throw new CountdownError("unreadable", id);
  }

  /** All readable countdowns, soonest end first and paused ones last. */
  async list(): Promise<Countdown[]> {
    const found: Countdown[] = [];
    for (const id of await this.ids()) {
      try {
        found.push(await this.load(id));
      } catch { /* removed meanwhile or unreadable */ }
    }
    const key = (item: Countdown) => `${item.ends_at ?? "9"} ${item.id}`;
    return found.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  }

  async pause(id?: string, now = Date.now()): Promise<Countdown> {
    const current = await this.changeable(id);
    // More than 366 days left can only come from another program and could not be read back.
    if (stateOf(current, now) !== "running" || leftMs(current, now) > MAX_MS) throw new CountdownError("state", current.id);
    const changed = { ...current, ends_at: null, remaining_ms: leftMs(current, now) };
    await this.write(changed);
    return changed;
  }

  async resume(id?: string, now = Date.now()): Promise<Countdown> {
    const current = await this.changeable(id);
    if (current.remaining_ms === null) throw new CountdownError("state", current.id);
    const changed = {
      ...current, ends_at: new Date(now + current.remaining_ms).toISOString(), remaining_ms: null,
    };
    await this.write(changed);
    return changed;
  }

  async stop(id?: string): Promise<Countdown> {
    const current = await this.changeable(id);
    await retry(WRITE_PATIENCE_MS, () => rm(this.path(current.id), { force: true }));
    this.started = this.started.filter((other) => other !== current.id);
    return current;
  }

  private async changeable(id = this.started.at(-1)): Promise<Countdown> {
    if (!id) throw new CountdownError("idNeeded");
    const current = await this.load(id);
    if (current.fixed) throw new CountdownError("fixed", id);
    return current;
  }

  private folder(): string {
    const configured = this.env.COUNTDOWN_DIR;
    if (!configured) return join(homedir(), ".countdowns");
    // A relative path, or one without a drive on Windows, would mean another folder in every program.
    const complete = process.platform !== "win32" || parse(configured).root.length > 1;
    if (!isAbsolute(configured) || !complete) throw new CountdownError("folder", configured);
    return configured;
  }

  private path(id: string): string {
    if (!ID.test(id)) throw new CountdownError("unknown", id);
    return join(this.folder(), `${id}.json`);
  }

  private async ids(): Promise<string[]> {
    try {
      const names = await readdir(this.folder());
      return names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5))
        .filter((id) => ID.test(id));
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(errorCode(error))) return [];
      throw error;
    }
  }

  /** Replace the file in one step, so a reader never sees half of it. */
  private async write(item: Countdown): Promise<void> {
    const folder = this.folder();
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const temporary = join(folder, `.${randomBytes(8).toString("hex")}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ schema: SCHEMA, ...item }), { flag: "wx", mode: 0o600 });
      await retry(WRITE_PATIENCE_MS, () => rename(temporary, this.path(item.id)));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Drop countdowns whose starter ended before it could remove them. */
  private async removeOld(now: number): Promise<void> {
    for (const item of await this.list()) {
      if (item.ends_at !== null && Date.parse(item.ends_at) + KEEP_EXPIRED_MS < now) {
        await rm(this.path(item.id), { force: true }).catch(() => undefined);
      }
    }
  }
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && [...value].length <= 200 && !UNPRINTABLE.test(value);
}

/** Date.parse accepts February 30 and hour 24; only a real point in time survives the way back. */
function isInstant(value: unknown): value is string {
  if (typeof value !== "string" || !INSTANT.test(value)) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

/** Every tool result reads the countdown, so a file that stays locked must not slow them down. */
const READ_PATIENCE_MS = 300;
/** The same for a folder that does not answer, such as a network drive that is away. */
const OWN_LIMIT_MS = 1000;
const WRITE_PATIENCE_MS = 3000;

/** Windows refuses for a moment to open, replace or delete a file another program is using. */
async function retry<T>(patienceMs: number, change: () => Promise<T>): Promise<T> {
  const giveUp = performance.now() + patienceMs;
  for (;;) {
    try {
      return await change();
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(errorCode(error)) || performance.now() > giveUp) throw error;
      // Short random pauses find a gap between readers; fixed ones can keep meeting the same reader.
      // Node before 24 cannot replace a file on Windows while anyone has it open, so many tries matter there.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
    }
  }
}
