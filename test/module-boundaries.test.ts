// Import boundaries that docs/architecture.md used to state in prose. Each one is read from the
// source text, so a new import across a boundary fails here rather than waiting for a reviewer
// who remembers the paragraph.
//
//   pnpm test:file test/module-boundaries.test.ts

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const KIT = dirname(dirname(fileURLToPath(import.meta.url)));
const src = (p: string) => readFileSync(join(KIT, p), "utf8");
// Static `import ... from "x"` (type-only marked), `export ... from "x"`, `import("x")` and `import "x"`.
const imports = (p: string) =>
  [...src(p).matchAll(/^\s*(?:import|export)\s+(type\s+)?[^"';]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gm)].map((m) => ({
    spec: m[2] ?? m[3] ?? m[4],
    typeOnly: Boolean(m[1]),
  }));
const walk = (dir: string): string[] =>
  readdirSync(join(KIT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
    return /\.(ts|tsx|mjs|js)$/.test(e.name) ? [p] : [];
  });

test("the import reader sees a file's imports, type-only ones marked", () => {
  const found = imports("src/herdr-core.ts");
  assert.ok(found.some((i) => i.spec === "./herdr.ts" && i.typeOnly));
  assert.ok(found.some((i) => i.spec === "node:fs" && !i.typeOnly));
});

test("the scheduler imports nothing from the pool: slots reach it through the plan's ports", () => {
  assert.deepEqual(
    imports("src/schedule.ts").filter((i) => i.spec.endsWith("/pool.ts")),
    [],
  );
});

test("the mod's shared hook files import nothing: Claude Code loads them without the kit's tree", () => {
  for (const f of ["run-live.ts", "run-record.ts", "idle.ts", "keep-warm.ts"]) {
    assert.deepEqual(imports(`mod/hooks/${f}`), [], `mod/hooks/${f}`);
  }
});

test("no file under mod/ imports from src/: the mod runs inside Claude Code, outside the kit", () => {
  const found = walk("mod").flatMap((p) => imports(p).filter((i) => /(^|\/)src\//.test(i.spec)).map((i) => `${p}: ${i.spec}`));
  assert.deepEqual(found, []);
});

test("osc7501.ts is pure: it imports nothing", () => {
  assert.deepEqual(imports("src/osc7501.ts"), []);
});

test("herdr-core.ts takes only types from herdr.ts: the two hosts share no state", () => {
  const values = imports("src/herdr-core.ts").filter((i) => i.spec.endsWith("/herdr.ts") && !i.typeOnly);
  assert.deepEqual(values, []);
});

test("every host git merge-tree runs through resolution.ts, which borrows only the shared objects", () => {
  const found = walk("src").filter((p) => p !== "src/resolution.ts" && /["']merge-tree["']/.test(src(p)));
  assert.deepEqual(found, []);
});
