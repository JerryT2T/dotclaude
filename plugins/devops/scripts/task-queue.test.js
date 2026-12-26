import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { run, isOpen, read } = createRequire(import.meta.url)("./task-queue.js");
let dir, file;
const T0 = 1_800_000_000_000;
const q = (args, now = T0) => run(args, { file, now });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "queue-")); file = path.join(dir, "d", "r.json"); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("task-queue", () => {
  test("no run without an end", () => {
    expect(q(["init", "a"]).ok).toBe(false);
    expect(q(["init", "--max", "3", "a"]).ok).toBe(false);
    expect(q(["init", "--max", "500", "--hours", "2", "a"]).ok).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("tasks in order, then the reason it stops", () => {
    q(["init", "--max", "5", "--hours", "2", "a", "b"]);
    expect(q(["next"]).task).toMatchObject({ id: 1, text: "a" });
    q(["done", "1", "--result", "ok", "--commit", "abc"]);
    expect(q(["next"]).task.id).toBe(2);
    q(["done", "2", "--result", "ok"]);
    expect(q(["next"])).toMatchObject({ stop: "every task is through", done: 2 });
  });

  test("the number of tasks and the time are hard limits, also for added tasks", () => {
    q(["init", "--max", "1", "--hours", "1", "a", "b"]);
    q(["add", "c"]);
    expect(q(["next"], T0 + 3600000).stop).toBe("time is up");
    q(["next"]); q(["done", "1", "--result", "ok"]);
    expect(q(["next"]).stop).toMatch(/limit of 1/);
  });

  test("a container that died mid-task gives the task back once, then it is given up", () => {
    q(["init", "--max", "5", "--hours", "2", "a", "b"]);
    q(["next"]);
    expect(q(["next"])).toMatchObject({ resumed: true, task: { id: 1 } });
    expect(q(["next"])).toMatchObject({ resumed: false, task: { id: 2 } });
    expect(read(file).tasks[0].state).toBe("given-up");
  });

  test("an open list is not overwritten, a closed one is", () => {
    q(["init", "--max", "5", "--hours", "2", "a"]);
    expect(q(["init", "--max", "5", "--hours", "2", "z"]).ok).toBe(false);
    q(["end"]);
    expect(isOpen(read(file), T0)).toBe(false);
    expect(q(["init", "--max", "5", "--hours", "2", "z"]).ok).toBe(true);
  });
});
