import { describe, expect, it } from "vitest";
import { compute, readSuite, SUITES, writeSuite } from "./conformance/harness.js";

// UPDATE_CONFORMANCE=1 regenerates the expectations from this implementation (the reference); review the diff.
const update = process.env.UPDATE_CONFORMANCE === "1";

for (const name of SUITES) {
  describe(`conformance: ${name}`, () => {
    const suite = readSuite(name);
    if (update) {
      it("regenerates expectations", async () => {
        for (const c of suite.cases) c.expect = await compute(name, c.input);
        writeSuite(name, suite);
      });
      return;
    }
    for (const c of suite.cases) {
      it(c.id, async () => {
        expect(c.expect, `${c.id} has no expectation; run with UPDATE_CONFORMANCE=1`).toBeDefined();
        expect(await compute(name, c.input)).toEqual(c.expect);
      });
    }
  });
}
