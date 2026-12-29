import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { clock, CountdownSession, decode, leftMs, parseDuration, stateOf } from "../src/countdown.js";

const ROOT = resolve(__dirname, "..");
// Copy of tests/fixtures/countdown-cases.json in open201miles/201miles-scheduler.
const CASES = JSON.parse(readFileSync(resolve(__dirname, "fixtures/countdown-cases.json"), "utf-8"));
const FIXED = { ...CASES.valid[0].file, id: "limit", fixed: true };
const NOW = Date.parse("2026-12-29T14:00:00.000Z");
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

let folder: string;
let session: CountdownSession;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "countdown-"));
  session = new CountdownSession({ COUNTDOWN_DIR: folder });
});
afterEach(() => rm(folder, { recursive: true, force: true }));

describe("format countdown.v1", () => {
  it.each(CASES.valid)("reads: $title", ({ file, now, state, left_ms, clock: shown }) => {
    const item = decode(bytes(file));
    const at = Date.parse(now);
    expect([stateOf(item, at), leftMs(item, at), clock(leftMs(item, at))]).toEqual([state, left_ms, shown]);
  });

  it.each(CASES.invalid)("refuses: $title", ({ file }) => {
    expect(() => decode(bytes(file))).toThrow("unreadable");
  });

  it("refuses broken, oversized and wrongly encoded files", () => {
    const valid = bytes(FIXED);
    expect(decode(valid).id).toBe("limit");
    for (const raw of [Buffer.from("{"), Buffer.from("null"), Buffer.concat([valid, Buffer.alloc(4096, " ")]),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]), Buffer.concat([Buffer.from([0xff]), valid])]) {
      expect(() => decode(raw)).toThrow("unreadable");
    }
    expect(() => decode(bytes({ ...FIXED, name: "\ud800" }))).toThrow("unreadable");
    expect(decode(bytes({ ...FIXED, name: "\u{1F600}".repeat(200) })).name).toHaveLength(400);
  });

  it("parses durations", () => {
    const cases = { "90": 90, "90s": 90, "5m": 300, "1h30m": 5400, " 1H ": 3600, "5:00": 300, "1:30:00": 5400 };
    for (const [text, seconds] of Object.entries(cases)) expect(parseDuration(text), text).toBe(seconds * 1000);
    for (const text of ["", "0", "-5", "5 m", "1.5h", "5:60", "m", "h5", "8785h", "\u0665"]) {
      expect(() => parseDuration(text), text).toThrow("duration");
    }
  });
});

describe("countdown session", () => {
  it("starts, pauses, resumes and stops the last own countdown", async () => {
    const started = await session.start("review", 60_000, "session 7", NOW);
    expect(await readdir(folder)).toEqual([`${started.id}.json`]);
    expect(leftMs(await session.pause(undefined, NOW + 15_000), NOW + 99_000)).toBe(45_000);
    await expect(session.pause()).rejects.toMatchObject({ code: "state" });
    const resumed = await session.resume(undefined, NOW + 99_000);
    expect(resumed.ends_at).toBe("2026-12-29T14:02:24.000Z");
    expect(await session.list()).toEqual([resumed]);
    await session.stop();
    expect(await readdir(folder)).toEqual([]);
    await expect(session.stop()).rejects.toMatchObject({ code: "idNeeded" });
  });

  it("shows only its own countdowns, but lists all of them by end", async () => {
    await writeFile(join(folder, "limit.json"), JSON.stringify(FIXED));
    await writeFile(join(folder, "broken.json"), "{");
    await writeFile(join(folder, "other.json"), JSON.stringify(FIXED));
    const other = new CountdownSession({ COUNTDOWN_DIR: folder, COUNTDOWN_ID: "limit" });
    const mine = await session.start("mine", 60_000, "", NOW);
    expect(await session.own()).toEqual([mine]);
    expect((await other.own()).map((item) => item.id)).toEqual(["limit"]);
    expect((await session.list()).map((item) => item.id)).toEqual([mine.id, "limit"]);
  });

  it("never changes a fixed countdown", async () => {
    await writeFile(join(folder, "limit.json"), JSON.stringify(FIXED));
    for (const change of ["pause", "resume", "stop"] as const) {
      await expect(session[change]("limit")).rejects.toMatchObject({ code: "fixed" });
    }
    expect(JSON.parse(await readFile(join(folder, "limit.json"), "utf-8"))).toEqual(FIXED);
  });

  it("refuses to pause what could not be read back", async () => {
    const { id, ends_at } = await session.start("far", 60_000);
    const path = join(folder, `${id}.json`);
    const far = (await readFile(path, "utf8")).replace(ends_at as string, "2999-01-01T00:00:00.000Z");
    await writeFile(path, far);
    await expect(session.pause(id)).rejects.toThrow("state");
    expect(await readFile(path, "utf8")).toBe(far);
  });

  it("does not wait for a folder that never answers", async () => {
    const { id } = await session.start("slow", 60_000);
    session.load = () => new Promise(() => {});
    expect(await session.own()).toEqual([]);
    expect(id).toBeTruthy();
  });

  it("keeps ids and folders inside their limits", async () => {
    for (const id of ["../x", "A", "", "-a"]) {
      await expect(session.load(id)).rejects.toMatchObject({ code: "unknown" });
    }
    for (const configured of ["relative", ...(process.platform === "win32" ? ["\\temp", "C:temp"] : [])]) {
      const wrong = new CountdownSession({ COUNTDOWN_DIR: configured, COUNTDOWN_ID: "limit" });
      await expect(wrong.start("x", 1000)).rejects.toMatchObject({ code: "folder" });
      expect(await wrong.own()).toEqual([]);
    }
    await expect(session.start("a\nb", 1000)).rejects.toMatchObject({ code: "text" });
  });

  it("removes countdowns that ended more than a day ago when starting", async () => {
    const day = 24 * 60 * 60 * 1000;
    const old = await session.start("old", 1000, "", NOW - day - 1001);
    const recent = await session.start("recent", 1000, "", NOW - day);
    await session.start("new", 1000, "", NOW);
    await expect(stat(join(folder, `${old.id}.json`))).rejects.toThrow();
    expect((await session.load(recent.id)).name).toBe("recent");
  });

  it("never shows a half written file, even with many readers", async () => {
    const { id } = await session.start("busy", 60_000);
    let done = false;
    // Readers share the thread pool of this process with the writer; more or faster ones starve it on Windows
    // with Node 20 and 22. This is still hundreds of reads per second, a real program reads once per tool call.
    const readers = Array.from({ length: 4 }, async () => {
      const other = new CountdownSession({ COUNTDOWN_DIR: folder });
      let reads = 0;
      for (; !done; reads++) {
        expect((await other.load(id)).name).toBe("busy");
        await new Promise((ready) => setTimeout(ready, 5));
      }
      return reads;
    });
    try {
      for (let round = 0; round < 40; round++) {
        await session.pause(id);
        await session.resume(id);
      }
    } finally {
      done = true;
    }
    for (const reads of await Promise.all(readers)) expect(reads).toBeGreaterThan(5);
    expect(await readdir(folder)).toEqual([`${id}.json`]);
  }, 30_000);
});

describe("remaining time over real stdio MCP transport", () => {
  const clients: Client[] = [];

  async function connect(env: Record<string, string> = {}) {
    const client = new Client({ name: "countdown-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [resolve(ROOT, "dist/index.js")], cwd: ROOT, stderr: "pipe",
      env: { ...getDefaultEnvironment(), FC_LANGUAGE: "de", COUNTDOWN_DIR: folder, ...env },
    }));
    clients.push(client);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { failed: result.isError === true, texts: (result.content as { text: string }[]).map((item) => item.text) };
    };
  }
  afterEach(() => Promise.all(clients.splice(0).map((client) => client.close())));

  it("ends every result with the own countdown and leaves other sessions alone", async () => {
    await writeFile(join(folder, "limit.json"), JSON.stringify({
      ...FIXED, name: "Lauf", ends_at: new Date(Date.now() + 3_600_000).toISOString(),
    }));
    const [limited, free] = await Promise.all([connect({ COUNTDOWN_ID: "limit" }), connect()]);

    expect((await free("fc_get_time")).texts).toHaveLength(1);
    expect((await limited("fc_get_time")).texts[1]).toMatch(/^\u23F3 Deine Zeitgrenze \(Lauf\): noch 59:\d\d$/);
    expect((await limited("fc_read_file", { path: join(folder, "missing") })).texts.at(-1)).toContain("(Lauf): noch");

    const started = await free("fc_countdown", { action: "start", name: "Prüfung", duration: "5m", owner: "B" });
    expect(started.texts).toHaveLength(1);
    expect(started.texts[0]).toMatch(/^\u23F3 Prüfung: noch (5:00|4:59) \u00B7 id [0-9a-f]{16} \u00B7 B \u00B7 diese Sitzung$/);
    expect((await free("fc_get_time")).texts[1]).toContain("Prüfung");
    expect((await limited("fc_get_time")).texts[1]).not.toContain("Prüfung");
    expect((await limited("fc_countdown", { action: "list" })).texts[0].split("\n")).toHaveLength(2);

    expect(await limited("fc_countdown", { action: "stop", id: "limit" })).toMatchObject({ failed: true });
    expect(await free("fc_countdown", { action: "start", name: "x" })).toMatchObject({ failed: true });
    expect(await free("fc_countdown", { action: "stop" })).toMatchObject({ failed: false });
    expect((await free("fc_get_time")).texts).toHaveLength(1);
  }, 40_000);
});
