import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TMP = fileURLToPath(new URL("../../.tmp/vitest", import.meta.url));

/** Create the run's temp dir (see vitest.config.ts) and delete it, with everything tests left in it, at the end. */
export default function setup(): () => void {
  mkdirSync(TMP, { recursive: true });
  return () => rmSync(TMP, { recursive: true, force: true });
}
