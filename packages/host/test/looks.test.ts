// Many processes look at one run at a time: whoever waits for it asks again and again whether it is driven.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { isDriven } from "../src/store.ts";

const LOOKERS = 4;

/** What a process says that looks for a second: how many looks found a driver, and how many it took. */
const looker = (dir: string): Promise<readonly [found: number, looks: number]> => new Promise((done, fail) => {
  const code = `import { isDriven } from ${JSON.stringify(join(import.meta.dirname, "../src/store.ts"))};
    let found = 0, looks = 0;
    for (const end = Date.now() + 1000; Date.now() < end; looks += 1) if (isDriven(${JSON.stringify(dir)})) found += 1;
    console.log(JSON.stringify([found, looks]));`;
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  child.stdout.on("data", (chunk) => { said += String(chunk); });
  child.on("close", (exit) => { if (exit === 0) done(JSON.parse(said)); else fail(new Error(`the looker ended with ${String(exit)}`)); });
});

test("processes that look whether a run is driven do not take each other for its driver", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "weef-looks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = new DatabaseSync(join(dir, "driver.sqlite"));
  t.after(() => lock.close());
  // As a driver takes it, and lets go.
  lock.exec("BEGIN EXCLUSIVE");
  assert.equal(isDriven(dir), true);
  lock.exec("ROLLBACK");
  const said = await Promise.all(Array.from({ length: LOOKERS }, () => looker(dir)));
  assert.ok(said.every(([, looks]) => looks > 100), JSON.stringify(said));
  assert.deepEqual(said.map(([found]) => found), said.map(() => 0));
  lock.exec("BEGIN EXCLUSIVE");
  assert.equal(isDriven(dir), true);
});
