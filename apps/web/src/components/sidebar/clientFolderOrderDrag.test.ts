import { describe, expect, it } from "vite-plus/test";

import { sidebarOrderHitOf } from "./clientFolderOrderDrag";

const row = (id: string) => ({ data: { current: { sidebarOrder: { level: "rail", id } } } });

describe("sidebarOrderHitOf", () => {
  it("reads the collision measured at release over dnd-kit's one-commit-late over", () => {
    expect(
      sidebarOrderHitOf({
        over: row("b"),
        collisions: [{ id: "c", data: { droppableContainer: row("c") } }],
      }),
    ).toEqual({ level: "rail", id: "c" });
  });

  it("falls back to over when no collision was measured", () => {
    expect(sidebarOrderHitOf({ over: row("b"), collisions: null })).toEqual({
      level: "rail",
      id: "b",
    });
  });
});
