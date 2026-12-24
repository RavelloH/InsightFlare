import { describe, expect, it } from "vitest";

import { createTaskSlots } from "@/lib/task-slots";

describe("task slots", () => {
  it("runs tasks in order and never more than the limit", async () => {
    const withSlot = createTaskSlots(2);
    const started: number[] = [];
    const finish: (() => void)[] = [];
    const tasks = Promise.all(
      [0, 1, 2, 3].map((id) =>
        withSlot(async () => {
          started.push(id);
          await new Promise<void>((resolve) => (finish[id] = resolve));
          return id;
        }),
      ),
    );
    expect(started).toEqual([0, 1]);
    finish[1]!();
    await expect.poll(() => started).toEqual([0, 1, 2]);
    finish[0]!();
    await expect.poll(() => started).toEqual([0, 1, 2, 3]);
    finish[2]!();
    finish[3]!();
    await expect(tasks).resolves.toEqual([0, 1, 2, 3]);
  });

  it("frees the place of a failed task", async () => {
    const withSlot = createTaskSlots(1);
    const failure = withSlot(() => Promise.reject(new Error("failed")));
    const next = withSlot(async () => "next");
    await expect(failure).rejects.toThrow("failed");
    await expect(next).resolves.toBe("next");
    await expect(withSlot(async () => "later")).resolves.toBe("later");
  });
});
