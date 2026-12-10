// Mistakes in .sandcastle/config.ts are refused before anything runs, with the key and what it
// takes: a syntax error reached the operator as a loader stack trace, and an unknown key (a typo
// such as `concurency`) or a wrong type (`concurrency: "two"`) was ignored, so the run used a default.
//
//   pnpm test:file test/config-shape.test.ts

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadProject } from "../src/config.ts";
import { OperatorError } from "../src/errors.ts";

const load = (body: string) => {
  const root = mkdtempSync(join(tmpdir(), "sc-config-"));
  mkdirSync(join(root, ".sandcastle"));
  writeFileSync(join(root, ".sandcastle/config.ts"), body);
  return loadProject(root);
};
const ok = 'name: "t", tracker: "files", gates: [{ name: "t", command: "true" }]';
const refused = async (extra: string, message: RegExp) => {
  await assert.rejects(load(`export default { ${ok}, ${extra} };\n`), (e: Error) => e instanceof OperatorError && message.test(e.message));
};

test("a syntax error is one line naming the place, not a stack trace", async () => {
  await assert.rejects(load("export default { gates: [ } };\n"), (e: Error) => e instanceof OperatorError && /^\.sandcastle\/config\.ts does not load: \.sandcastle\/config\.ts:1:\d+: ERROR/.test(e.message));
});

test("an unknown key is refused, with the nearest real one", async () => {
  await refused("concurency: 2", /unknown key `concurency` - did you mean `concurrency`\?/);
  await refused("repair: { attempt: 2 }", /unknown key `repair\.attempt` - did you mean `repair\.attempts`\?/);
  await refused("frobnicate: 1", /unknown key `frobnicate` \(the kit's docs\/configuration\.md lists the keys/);
});

test("wrong types are refused with what the key takes", async () => {
  await refused('concurrency: "two"', /`concurrency` must be a whole number of 1 or more, not "two"/);
  await refused("concurrency: 0", /`concurrency` must be a whole number of 1 or more, not 0/);
  await refused("repair: { attempts: -1 }", /`repair\.attempts` must be a whole number of 0 or more/);
  await refused('protectedPaths: ".github"', /`protectedPaths` must be a list of strings/);
  await refused('unheldPaths: ".claude/skills/"', /`unheldPaths` must be a list of strings, such as \[".claude\/skills\/"\]/);
  await refused('unheldPaths: ["../.envrc"]', /`unheldPaths` entry "..\/.envrc" names no path in the project/);
  await refused("autonomy: 5", /`autonomy` must be 0, 1, 2, 3 or "drain"/);
  await refused('autonomy: "forever"', /`autonomy` must be 0, 1, 2, 3 or "drain", not "forever"/);
  await assert.rejects(load('export default { name: "t", gates: [{ name: "t" }] };\n'), /each gate needs a `name` and a `command`/);
  await assert.rejects(load('export default { name: "t", gates: [] };\n'), /at least one gate/);
});

test('autonomy: "drain" is accepted', async () => {
  assert.equal((await load(`export default { ${ok}, autonomy: "drain" };\n`)).autonomy, "drain");
});

test("a valid config, repair off included, loads", async () => {
  const p = await load(`export default { ${ok}, concurrency: 2, repair: { attempts: 0 }, protectedPaths: ["infra/"], unheldPaths: [".claude/skills/", ".prettierrc.json"], lean: { keep: [], dropHooks: [] } };\n`);
  assert.equal(p.concurrency, 2);
  assert.equal(p.repair.attempts, 0);
  assert.deepEqual(p.unheldPaths, [".claude/skills/", ".prettierrc.json"]);
});

// #996: `gateEnv` and `agentEnv` name credentials-file keys a sandbox may see; a gate never gets an agent's credential.
test("gateEnv and agentEnv take variable names, and gateEnv no agent credential", async () => {
  await refused('gateEnv: "NPM_TOKEN"', /`gateEnv` must be a list of environment variable names/);
  await refused('agentEnv: ["NOT A NAME"]', /`agentEnv` must be a list of environment variable names/);
  await refused('gateEnv: ["NPM_TOKEN", "GH_TOKEN"]', /`gateEnv` names GH_TOKEN, an agent's credential/);
  // #1055: Sandcastle 0.19.0 sets a sandbox's variables in the host Docker CLI's own environment, where the loader reads these.
  await refused('agentEnv: ["SERVICE_KEY", "LD_PRELOAD"]', /`agentEnv` names LD_PRELOAD, which the dynamic loader reads.*Dockerfile/s);
  await refused('gateEnv: ["DYLD_INSERT_LIBRARIES", "LD_LIBRARY_PATH"]', /`gateEnv` names DYLD_INSERT_LIBRARIES, LD_LIBRARY_PATH, which the dynamic loader reads/);
  const project = await load(`export default { ${ok}, gateEnv: ["NPM_TOKEN"], agentEnv: ["SERVICE_KEY"] };\n`);
  assert.deepEqual([project.gateEnv, project.agentEnv], [["NPM_TOKEN"], ["SERVICE_KEY"]]);
});
