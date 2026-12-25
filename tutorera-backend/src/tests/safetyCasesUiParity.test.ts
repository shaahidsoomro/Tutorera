// The admin Safety Cases page hides actions using a copy of the backend transition table.
// This fails when the copy drifts, so the UI never offers a move the API would reject.
import fs from "fs";
import path from "path";
import { SAFETY_STATUS_TRANSITIONS } from "../services/safetyCaseWorkflow.service";

const FRONTEND_FILE = path.resolve(__dirname, "../../../tutorera-frontend/src/lib/safetyCases.ts");
const describeIfPresent = fs.existsSync(FRONTEND_FILE) ? describe : describe.skip;

describeIfPresent("frontend safety-case transition table parity", () => {
  it("matches the backend SAFETY_STATUS_TRANSITIONS", () => {
    const src = fs.readFileSync(FRONTEND_FILE, "utf8");
    const start = src.indexOf("SAFETY_STATUS_TRANSITIONS: Record<string, readonly string[]> =");
    expect(start).toBeGreaterThan(-1);
    const open = src.indexOf("{", src.indexOf("=", start));
    const end = src.indexOf("\n};", open);
    const frontend = new Function(`return (${src.slice(open, end + 2)});`)() as Record<string, string[]>;
    expect(frontend).toEqual(JSON.parse(JSON.stringify(SAFETY_STATUS_TRANSITIONS)));
  });
});
