// Guards audit finding F-f: the admin UI permission map must mirror the backend map,
// otherwise roles see (or are bounced from) pages the API would allow/deny differently.
import fs from "fs";
import path from "path";
import { ROLE_PERMISSIONS } from "../config/rbac";

const FRONTEND_FILE = path.resolve(__dirname, "../../../tutorera-frontend/src/lib/adminPermissions.ts");

function loadFrontendMap(): Record<string, string[]> {
  const src = fs.readFileSync(FRONTEND_FILE, "utf8");
  const start = src.indexOf("ROLE_PERMISSIONS: Record<string, string[]> =");
  if (start < 0) throw new Error("ROLE_PERMISSIONS declaration not found in frontend adminPermissions.ts");
  const open = src.indexOf("{", start);
  const end = src.indexOf("\n};", open);
  const literal = src.slice(open, end + 2);
  // The literal is plain data (string arrays), so evaluating it is safe and avoids a TS transform.
  return new Function(`return (${literal});`)() as Record<string, string[]>;
}

const describeIfPresent = fs.existsSync(FRONTEND_FILE) ? describe : describe.skip;

describeIfPresent("frontend admin permission map parity (F-f)", () => {
  const frontend = loadFrontendMap();

  it("defines exactly the same roles as the backend", () => {
    expect(Object.keys(frontend).sort()).toEqual(Object.keys(ROLE_PERMISSIONS).sort());
  });

  it.each(Object.keys(ROLE_PERMISSIONS))("role %s has identical permissions", (role) => {
    expect([...frontend[role]].sort()).toEqual([...(ROLE_PERMISSIONS as Record<string, string[]>)[role]].sort());
  });
});
