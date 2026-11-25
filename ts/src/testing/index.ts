/**
 * Test helpers for Viewport Context. Public API: documented, typed and semver-covered (FOUNDATIONS 9).
 *
 *     const run = await script(load("refunds"), call("issue_refund", { order_id: "A-1001" }), say("Done")).run(session);
 *     expect(run.session).toHaveLoaded("refunds");
 *     expect(run).toInvalidateCacheAtMost(1);
 */
export { type FakeSkillSpec, fakeSkills, fakeTool, fixedCounter, skillsDir, wordCounter } from "./fakes.js";
export { contextMatchers, type LoadedExpectation, promptSerializer } from "./matchers.js";
export { call, load, Run, Script, type Step, say, script } from "./script.js";
