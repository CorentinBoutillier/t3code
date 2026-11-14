import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadSidebarMinimumWidth,
  THREAD_SIDEBAR_CLIENT_RAIL_WIDTH,
} from "./threadSidebarWidth";

describe("resolveThreadSidebarMinimumWidth", () => {
  it("adds the client rail's column so the list keeps its own minimum", () => {
    expect(resolveThreadSidebarMinimumWidth(0)).toBe(208);
    expect(resolveThreadSidebarMinimumWidth(0, THREAD_SIDEBAR_CLIENT_RAIL_WIDTH)).toBe(272);
    expect(resolveThreadSidebarMinimumWidth(300, THREAD_SIDEBAR_CLIENT_RAIL_WIDTH)).toBe(300);
  });
});
