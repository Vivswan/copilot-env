// What would drift silently: `--days` and `--month` each name a window, and the CLI must refuse
// the pair rather than let one quietly win.
import { parseWindowFlags } from "../../../src/commands/look/cost.ts";
import { expect, test } from "../../helpers/testing.ts";

test("parseWindowFlags: --month is the month window, --days a calendar window, and the pair is refused", () => {
  expect(parseWindowFlags(undefined, true)).toEqual({ kind: "month" });
  expect(parseWindowFlags("7", false)).toEqual({ kind: "calendar", days: 7 });
  expect(() => parseWindowFlags("7", true)).toThrow("--month and --days");
});
