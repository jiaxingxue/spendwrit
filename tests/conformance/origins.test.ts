// Public-file and network conformance per origin (MVP Profile 0.3 §2 to §4; design §2.2, §3).
// Gated by tests/support/origins.ts (DECISIONS #5): an origin that is not built is skipped
// with the reason in the group name; once it exists every test here must pass.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORIGINS, resolveOrigin, startTarget, type OriginName } from "../support/origins";
import * as c from "../support/checks";

for (const origin of ORIGINS) {
  const target = resolveOrigin(origin);
  const label = target.mode === "absent" ? `${origin} (skipped: ${target.reason})` : `${origin} (${target.mode})`;
  describe.skipIf(target.mode === "absent")(label, () => {
    let site: c.Site;
    let close = async () => {};
    beforeAll(async () => {
      const t = await startTarget(target);
      close = t.close;
      site = await c.loadSite(origin as OriginName, t.url, target.mode === "local" ? target.dir : undefined);
    });
    afterAll(() => close());

    for (const [title, check, only] of c.CHECKS) {
      if (!only || only === origin) it(title, async () => expect(await check(site)).toEqual([]));
    }
  });
}
