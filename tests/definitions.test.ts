import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { explorerChanges, folderChanges, folderMark, rowTop } from "../src/SourceExplorer.tsx";
import { functionDefinition } from "../server/definitions.ts";
import { referenceBlocks, referenceFiles, type Reference } from "../src/references.ts";
import { readInstalledFile } from "../server/package-definitions.ts";
import { reviewSource, sourceHash } from "../server/review-source.ts";
import { comparison } from "../server/git.ts";
import type { ChangedFile, Mode } from "../src/types.ts";

const opened = (found: Awaited<ReturnType<typeof functionDefinition>>) => {
  if ("references" in found) throw new Error("The click landed on the definition itself.");
  return found;
};

// A committed worktree with packages installed but ignored, as a real checkout has them.
async function worktree(t: TestContext, files: Record<string, string>) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "package-definition-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  for (const [file, text] of Object.entries({ ".gitignore": "node_modules/\n", ...files })) {
    await mkdir(dirname(join(path, file)), { recursive: true });
    await writeFile(join(path, file), text);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
  git("init", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Reader", "-c", "user.email=test@example.test", "commit", "-m", "Base");
  const version = (await comparison(path, "main", "working")).version;
  // Where `name` appears inside the first line containing `context`.
  const at = (file: string, context: string, name: string) => {
    const lines = files[file].split("\n");
    const line = lines.findIndex(text => text.includes(context));
    assert.notEqual(line, -1, `${context} is in ${file}`);
    return [file, line + 1, lines[line].indexOf(context) + context.indexOf(name), name] as const;
  };
  const lookup = (file: string, context: string, name: string) =>
    functionDefinition(path, "main", "working", "new", ...at(file, context, name), version);
  const click = async (file: string, context: string, name: string) => opened(await lookup(file, context, name));
  const uses = async (file: string, context: string, name: string) => {
    const found = await lookup(file, context, name);
    assert.ok("references" in found, `${name} in ${context} is where it's defined`);
    return { ...found, lines: found.references.map(({ file, line, text, marks }) =>
      `${file}:${line} ${marks.map(([start, end]) => text.slice(start, end)).join(",")}`) };
  };
  return { path, click, uses };
}

const packages = {
  "node_modules/typed/package.json": '{"name":"typed","version":"1.2.3","types":"index.d.ts"}',
  "node_modules/typed/index.d.ts": '/// <reference path="./common.d.ts" />\ndeclare const typed: typed.Static;\nexport = typed;\n',
  "node_modules/typed/common.d.ts": "declare namespace typed {\n  interface Static {\n    pick(value: string): string;\n  }\n}\n",
  "node_modules/plain/package.json": '{"name":"plain","version":"0.1.0","main":"lib/index.js"}',
  "node_modules/plain/lib/index.js": "function helper() {\n  return 1;\n}\nexports.run = function run() {\n  return helper();\n};\n",
  "node_modules/typed-db/package.json": '{"name":"typed-db","version":"2.0.0","types":"index.d.ts"}',
  "node_modules/typed-db/index.d.ts": "export interface Query {\n  where(column: string): Query;\n  select(): Query;\n}\nexport default function connect(): Query;\n",
};

test("follow an aliased call through a barrel in the selected version, respecting local shadowing", async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "definition-test-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
  const write = (file: string, code: string) => writeFile(join(path, file), code);
  git("init", "-b", "main");
  git("config", "user.name", "Reader");
  git("config", "user.email", "reader@example.test");
  await write("tsconfig.json", '{"compilerOptions":{"paths":{"@utils":["./barrel"]}}}');
  await write("barrel.ts", 'export { default as format } from "./implementation.js"');
  await write("call.ts", 'import { format as show } from "@utils";\nshow();\n{ const show = () => "local";\nshow(); }');
  const moduleText = (value: string) => `const label = "format";\nexport default function format() { return "${value}"; }\nexport { label };`;
  const implementation = (value: string) => write("implementation.ts", moduleText(value));
  await implementation("base");
  git("add", ".");
  git("commit", "-m", "Base");
  git("switch", "-c", "feature");
  await implementation("head");
  git("commit", "-am", "Head");
  await implementation("index");
  git("add", ".");
  await implementation("working");
  const lookup = async (mode: Mode, side: string, line = 2) =>
    opened(await functionDefinition(path, "main", mode, side, "call.ts", line, 0, "show", (await comparison(path, "main", mode)).version));
  for (const [mode, side, value] of [
    ["branch", "old", "base"], ["branch", "new", "head"], ["staged", "new", "index"], ["working", "new", "working"],
  ] as const) {
    const found = await lookup(mode, side);
    assert.equal(found.file, "implementation.ts");
    assert.equal(found.code, moduleText(value));
    assert.equal(found.line, 2);
    assert.ok(found.paths.includes("barrel.ts"));
  }
  assert.equal((await lookup("branch", "new", 4)).line, 3);
});

test("the browser lists unchanged files from the selected version and detects a different working copy", async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "source-browser-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
  run("init", "-b", "main");
  await writeFile(join(path, "helper.ts"), "export const helper = 1;\n");
  run("add", ".");
  run("-c", "user.name=Reader", "-c", "user.email=test@example.test", "commit", "-m", "Initial");
  await writeFile(join(path, "helper.ts"), "export const helper = 2;\n");
  await writeFile(join(path, "local.txt"), "local");
  await symlink(join(tmpdir(), "outside-source.ts"), join(path, "link.ts"));
  const browse = async (mode: Mode) => reviewSource({ path, base: "main", mode, side: "new",
    version: (await comparison(path, "main", mode)).version });
  const committed = await browse("branch");
  assert.deepEqual([...committed.files], ["helper.ts"]);
  const before = await committed.read("helper.ts");
  assert.match(before, /1;/);
  assert.equal(await committed.editorTarget("helper.ts", before), null);
  const working = await browse("working");
  assert.ok(working.files.has("local.txt"));
  assert.equal(await working.editorTarget("local.txt", "local"), sourceHash("local"));
  await assert.rejects(working.read("../outside-source.ts"));
  await assert.rejects(working.read("link.ts"));
});

test("the Explorer colors additions, edits and deletions and opens absent files on their available side", async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "explorer-status-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
  git("init", "-b", "main");
  for (const file of ["removed.ts", "edited.ts", "unchanged.ts", "old-name.ts"])
    await writeFile(join(path, file), "export default " + JSON.stringify(file));
  git("add", ".");
  git("-c", "user.name=Reader", "-c", "user.email=test@example.test", "commit", "-m", "Base");
  git("mv", "old-name.ts", "new-name.ts");
  await rm(join(path, "removed.ts"));
  await writeFile(join(path, "added.ts"), "export default 1");
  await writeFile(join(path, "edited.ts"), "export default 2");
  const version = (await comparison(path, "main", "working")).version;
  const source = { path, base: "main", mode: "working" as const, version };
  const after = await reviewSource({ ...source, side: "new" });
  const before = await reviewSource({ ...source, side: "old" });
  const changes = explorerChanges(after.changes);
  for (const [file, mark, side] of [
    ["added.ts", "A", "new"], ["edited.ts", "M", undefined], ["removed.ts", "D", "old"],
    ["old-name.ts", "D", "old"], ["new-name.ts", "A", "new"],
  ] as const) {
    assert.equal(changes.get(file)?.mark, mark);
    assert.equal(changes.get(file)?.side, side);
    assert.match(await (side === "old" ? before : after).read(file), /export default/);
  }
  assert.equal(changes.has("unchanged.ts"), false);
});

test("a changed file comes with its whole diff on each side that has it, so the viewer can show it", async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "source-diff-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
  const lines = (name: string) => Array.from({ length: 20 }, (_, i) => `export const ${name}${i} = ${i};`).join("\n") + "\n";
  git("init", "-b", "main");
  for (const file of ["removed.ts", "unchanged.ts"]) await writeFile(join(path, file), "export default 1;\n");
  await writeFile(join(path, "old-name.ts"), lines("moved"));
  await writeFile(join(path, "edited.ts"), "export function helper() {}\n" + lines("edited"));
  await writeFile(join(path, "call.ts"), 'import { helper } from "./edited";\nhelper();\n');
  git("add", ".");
  git("-c", "user.name=Reader", "-c", "user.email=test@example.test", "commit", "-m", "Base");
  git("mv", "old-name.ts", "new-name.ts");
  await writeFile(join(path, "new-name.ts"), lines("moved").replace("moved19 = 19", "moved19 = 190"));
  await rm(join(path, "removed.ts"));
  await writeFile(join(path, "added.ts"), "export default 2;\n");
  await writeFile(join(path, "edited.ts"), "export function helper() {}\n" + lines("edited").replace("edited9 = 9", "edited9 = 90"));
  const version = (await comparison(path, "main", "working")).version;
  const source = { path, base: "main", mode: "working" as const, version };
  const after = await reviewSource({ ...source, side: "new" });
  const before = await reviewSource({ ...source, side: "old" });
  const rows = (patch = "") => patch.split("\n").filter(line => /^[ +-]/.test(line) && !/^(---|\+\+\+) /.test(line));

  const edited = await after.diff("edited.ts");
  assert.equal(edited?.path, "edited.ts");
  assert.equal(rows(edited?.patch).length, 22, "every line of the file, not just the change and its context");
  assert.deepEqual(await before.diff("edited.ts"), edited);
  assert.deepEqual(rows((await after.diff("added.ts"))?.patch), ["+export default 2;"]);
  assert.deepEqual(rows((await before.diff("removed.ts"))?.patch), ["-export default 1;"]);
  const renamed = await before.diff("old-name.ts");
  assert.equal(renamed?.path, "new-name.ts");
  assert.equal(renamed?.oldPath, "old-name.ts");
  assert.deepEqual(await after.diff("new-name.ts"), renamed);
  for (const [side, file] of [[after, "unchanged.ts"], [after, "removed.ts"], [before, "added.ts"]] as const)
    assert.equal(await side.diff(file), undefined, file);

  const found = opened(await functionDefinition(path, "main", "working", "new", "call.ts", 2, 0, "helper", version));
  assert.equal(found.file, "edited.ts");
  assert.deepEqual(found.diff, edited);
});

test("a library call opens the installed package's source, even through a repository barrel", async t => {
  const { path, click } = await worktree(t, {
    ...packages,
    "barrel.ts": 'export { run } from "plain";\n',
    "call.ts": 'import { pick } from "typed";\nimport _ from "typed";\nimport { run } from "./barrel";\nimport { gone } from "missing-package";\npick("a");\n_.pick("b");\nrun();\ngone();\n',
    "required.js": 'const { run } = require("plain");\nconst { run: go } = require("plain");\nrun();\ngo();\n',
  });
  const pick = await click("call.ts", 'pick("a")', "pick");
  assert.equal(pick.file, "node_modules/typed/common.d.ts");
  assert.equal(pick.line, 3);
  assert.deepEqual(pick.package, { name: "typed", version: "1.2.3" });
  assert.equal(pick.editorTarget, sourceHash(pick.code));
  assert.equal((await click("call.ts", '_.pick("b")', "pick")).file, "node_modules/typed/common.d.ts");
  const run = await click("call.ts", "run();", "run");
  assert.equal(run.file, "node_modules/plain/lib/index.js");
  assert.equal(run.line, 4);
  assert.deepEqual(run.package, { name: "plain", version: "0.1.0" });
  for (const [context, name] of [["run();", "run"], ["go();", "go"]] as const) {
    const required = await click("required.js", context, name);
    assert.deepEqual([required.file, required.line], ["node_modules/plain/lib/index.js", 4], name);
  }
  await assert.rejects(click("call.ts", "gone();", "gone"), /“gone” comes from missing-package, which isn't installed/);

  const version = (await comparison(path, "main", "working")).version;
  const inside = opened(await functionDefinition(path, "main", "working", "new", "node_modules/plain/lib/index.js", 5, 9, "helper", version));
  assert.equal(inside.file, "node_modules/plain/lib/index.js");
  assert.equal(inside.line, 1);
});

test("a method call resolves through types to the package or repository file that declares it", async t => {
  const { click } = await worktree(t, {
    ...packages,
    "db.js": 'import connect from "typed-db";\nfunction create() {\n  return connect();\n}\nexport const db = create();\n',
    "box.ts": "export const box = { /* TypeScript also breaks lines at \u2028 */\n  open() {\n    return 1;\n  },\n};\n",
    "query.ts": 'import { db } from "./db";\nimport { box } from "./box";\ndb.where("a").select();\nbox.open();\nObject.keys(box);\n',
  });
  const select = await click("query.ts", "select()", "select");
  assert.equal(select.file, "node_modules/typed-db/index.d.ts");
  assert.equal(select.line, 3);
  assert.deepEqual(select.package, { name: "typed-db", version: "2.0.0" });
  assert.equal((await click("query.ts", 'where("a")', "where")).line, 2);
  const open = await click("query.ts", "box.open()", "open");
  assert.equal(open.file, "box.ts");
  assert.equal(open.line, 2);
  assert.equal(open.package, undefined);
  await assert.rejects(click("query.ts", "Object.keys", "keys"), /No definition found for “keys”/);
});

test("a constant, type, component or prop opens where it's defined, and lists its uses where it's defined", async t => {
  const { click, uses } = await worktree(t, {
    "config.ts": "export const LIMIT = 20;\nexport interface Options {\n  mode: string;\n}\nexport enum Color { Red, Green }\n",
    "Child.tsx": "export function Child({ value }: { value: number }) {\n  return <b>{value}</b>;\n}\nexport const Group = { Item: Child };\n",
    "use.tsx": [
      'import { LIMIT, Color, type Options } from "./config";',
      'import * as config from "./config";',
      'import { Child, Group } from "./Child";',
      "export const total = LIMIT + config.LIMIT;",
      "export const copy = { LIMIT };",
      'const options: Options = { mode: "fast" };',
      "const { mode } = options;",
      "let kind: config.Options;",
      "export const tint = Color.Green;",
      "export const view = <Child value={LIMIT} />;",
      "export const nested = <Group.Item value={mode.length}></Group.Item>;",
    ].join("\n") + "\n",
  });
  for (const [context, name, file, line] of [
    ["LIMIT + config", "LIMIT", "config.ts", 1],
    ["config.LIMIT;", "LIMIT", "config.ts", 1],
    ["{ LIMIT }", "LIMIT", "config.ts", 1],
    ["options: Options", "Options", "config.ts", 2],
    ["config.Options", "Options", "config.ts", 2],
    ['{ mode: "fast" }', "mode", "config.ts", 3],
    ["{ mode } =", "mode", "config.ts", 3],
    ["Color.Green", "Green", "config.ts", 5],
    ["<Child value", "Child", "Child.tsx", 1],
    ["Child value=", "value", "Child.tsx", 1],
    ["<Group.Item", "Item", "Child.tsx", 4],
    ["</Group.Item>", "Group", "Child.tsx", 4],
  ] as const) {
    const found = await click("use.tsx", context, name);
    assert.deepEqual([found.file, found.line], [file, line], `${name} in ${context}`);
  }
  assert.deepEqual((await uses("config.ts", "const LIMIT", "LIMIT")).lines, ["use.tsx:4 LIMIT,LIMIT", "use.tsx:5 LIMIT", "use.tsx:10 LIMIT"]);
  assert.deepEqual((await uses("config.ts", "interface Options", "Options")).lines, ["use.tsx:6 Options", "use.tsx:8 Options"]);
  assert.deepEqual((await uses("use.tsx", "const total", "total")).lines, []);
  assert.deepEqual((await uses("Child.tsx", "Child({ value }", "value")).lines,
    ["Child.tsx:2 value", "use.tsx:10 value", "use.tsx:11 value"]);
});

test("installed files must stay inside the worktree's node_modules", async t => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "outside-package-")));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "package.json"), '{"name":"escape","types":"index.d.ts"}');
  await writeFile(join(outside, "index.d.ts"), "export declare function leak(): void;\n");
  const { path, click } = await worktree(t, { ...packages, "call.ts": 'import { leak } from "escape";\nleak();\n' });
  await symlink(outside, join(path, "node_modules/escape"));
  await assert.rejects(click("call.ts", "leak();", "leak"), /“leak” comes from escape, which isn't installed/);
  assert.throws(() => readInstalledFile(path, "node_modules/escape/index.d.ts"), /can't be previewed/);
  assert.throws(() => readInstalledFile(path, "node_modules/../call.ts"), /outside the comparison/);
  assert.throws(() => readInstalledFile(path, "call.ts"), /outside the comparison/);
  const typed = readInstalledFile(path, "node_modules/typed/common.d.ts");
  assert.match(typed.code, /pick\(value: string\)/);
  assert.deepEqual(typed.package, { name: "typed", version: "1.2.3" });
});

test("a folder takes the color of what changed inside it", () => {
  const file = (path: string, status: string) => ({ path, status, additions: 0, deletions: 0, binary: false }) as ChangedFile;
  const folders = folderChanges(explorerChanges([
    file("src/a.ts", "A"), file("src/b.ts", "M"), file("src/new/c.ts", "A"),
    file("docs/old.md", "D"), file("lib/x.ts", "A"), file("lib/y.ts", "D"),
  ]));
  assert.deepEqual(folders.get("src"), { A: 2, M: 1, D: 0 });
  assert.deepEqual(folders.get("src/new"), { A: 1, M: 0, D: 0 });
  assert.equal(folders.has("src/a.ts"), false);
  assert.equal(folderMark(folders.get("src")!), "M");
  assert.equal(folderMark(folders.get("src/new")!), "A");
  assert.equal(folderMark(folders.get("docs")!), "D");
  assert.equal(folderMark(folders.get("lib")!), "M");
});

test("the Explorer finds a file row where it is, not where its folder starts", () => {
  const at = (top: number) => ({ getBoundingClientRect: () => ({ top }) });
  const tree = { ...at(44), scrollTop: 520 } as unknown as HTMLElement;
  const file = { ...at(1133), parentElement: at(460), hasAttribute: () => false } as unknown as HTMLElement;
  assert.equal(rowTop(tree, file), 1609);
  // A folder row stuck to the top reads its branch, which starts where the row really is.
  const stuck = { ...at(116), parentElement: at(-300), hasAttribute: (name: string) => name === "aria-expanded" } as unknown as HTMLElement;
  assert.equal(rowTop(tree, stuck), 176);
});

test("a workspace package resolves to its source in the review, and its link never reads other worktree files", async t => {
  const { path, click } = await worktree(t, {
    ".gitignore": "node_modules/\n.env\n",
    "packages/shared/package.json": '{"name":"@org/shared","main":"src/index.ts"}',
    "packages/shared/src/index.ts": "/* Shared helpers\u2028for every app */\nexport function helper() {\n  return 1;\n}\n",
    "packages/shared/.env": "SECRET=hunter2\n",
    "apps/web/call.ts": 'import { helper } from "@org/shared";\nhelper();\n',
  });
  await mkdir(join(path, "node_modules/@org"), { recursive: true });
  await symlink("../../packages/shared", join(path, "node_modules/@org/shared"));
  await symlink("..", join(path, "node_modules/self"));
  const helper = await click("apps/web/call.ts", "helper();", "helper");
  assert.equal(helper.file, "packages/shared/src/index.ts");
  assert.equal(helper.line, 2);
  assert.equal(helper.package, undefined);
  assert.throws(() => readInstalledFile(path, "node_modules/@org/shared/.env"), /can't be previewed/);
  assert.throws(() => readInstalledFile(path, "node_modules/@org/shared/package.json"), /can't be previewed/);
  assert.throws(() => readInstalledFile(path, "node_modules/self/.git/config"), /can't be previewed/);
});

test("a function clicked where it's defined lists every line that calls it, through barrels, renames and namespaces", async t => {
  const { uses } = await worktree(t, {
    "lib/format.ts": "export function format(value: string) {\n  return value.trim();\n}\nexport const twice = (value: string) => format(format(value));\nexport function unused() {}\n",
    "lib/index.ts": 'export { format } from "./format";\nexport { format as show } from "./format";\n',
    "app/direct.ts": 'import { format } from "../lib/format";\n// format the label\nconst label = "format";\nexport const title = format(label);\n',
    "app/barrel.ts": 'import { format, show } from "../lib";\nexport const a = format("a");\nexport const b = show("b");\n',
    "app/alias.ts": 'import { format as clean } from "../lib/format";\nexport const c = clean("c");\n',
    "app/namespace.ts": 'import * as lib from "../lib/format";\nexport const d = lib.format("d");\n',
    "app/other.ts": 'function format(value: string) {\n  return value;\n}\nexport const e = format("e");\n',
    "app/shadow.ts": 'import { format } from "../lib/format";\nexport function run(format: (value: string) => string) {\n  return format("f");\n}\nexport const g = format("g");\n',
  });
  const format = await uses("lib/format.ts", "function format", "format");
  assert.deepEqual(format.lines, [
    "lib/format.ts:4 format,format", "app/alias.ts:2 clean", "app/barrel.ts:2 format", "app/barrel.ts:3 show",
    "app/direct.ts:4 format", "app/namespace.ts:2 format", "app/shadow.ts:5 format",
  ]);
  assert.equal(format.references[0].text, "export const twice = (value: string) => format(format(value));");
  assert.deepEqual(format.references.filter(({ file }) => ["lib/format.ts", "app/direct.ts"].includes(file))
    .map(({ before, after }) => [before, after]), [["}", "export function unused() {}"], ['const label = "format";', undefined]]);
  assert.deepEqual([format.calls, format.mentioned, format.searched], [true, 8, 8]);
  const unused = await uses("lib/format.ts", "function unused", "unused");
  assert.deepEqual([unused.references, unused.calls, unused.mentioned], [[], true, 1]);
});

test("a default export is found under each name it's imported or re-exported as", async t => {
  const { uses } = await worktree(t, {
    "components/Card.tsx": "export default function Card({ title }: { title: string }) {\n  return <h2>{title}</h2>;\n}\n",
    "pages/home.tsx": 'import Tile from "../components/Card";\nexport const home = <Tile title="Home"></Tile>;\n',
    "pages/index.ts": 'export { default as Panel } from "../components/Card";\n',
    "pages/use.tsx": 'import { Panel } from "./index";\nexport const page = <Panel title="Use" />;\n',
    "pages/named.tsx": 'import { default as Tile } from "../components/Card";\nexport const named = <Tile title="Named" />;\n',
    "components/index.ts": 'export { default } from "./Card";\n',
    "pages/barrel.tsx": 'import Thing from "../components";\nexport const barrel = <Thing title="Barrel" />;\n',
    "ui/index.ts": 'export { default } from "../components";\n',
    "pages/ui.tsx": 'import Widget from "../ui";\nexport const ui = <Widget title="UI" />;\n',
    "widgets/index.ts": 'import Card from "../components/Card";\nexport default Card;\n',
    "pages/widget.tsx": 'import Gadget from "../widgets";\nexport const widget = <Gadget title="Widget" />;\n',
  });
  const card = await uses("components/Card.tsx", "function Card", "Card");
  assert.deepEqual(card.lines, [
    "pages/barrel.tsx:2 Thing", "pages/home.tsx:2 Tile,Tile", "pages/named.tsx:2 Tile", "pages/ui.tsx:2 Widget", "pages/use.tsx:2 Panel",
    "pages/widget.tsx:2 Gadget",
  ]);
  assert.equal(card.calls, false, "a component is used, not called");
});

test("a method's uses are placed through the types of the values they're called on", async t => {
  const { uses } = await worktree(t, {
    "box.ts": "export class Box {\n  open() {\n    return this.size();\n  }\n  size() {\n    return 1;\n  }\n}\nexport class Crate {\n  open() {\n    return 2;\n  }\n}\n",
    "use.ts": 'import { Box, Crate } from "./box";\nconst box = new Box();\nconst other = new Crate();\nbox.open();\nother.open();\nnew Box().size();\n',
  });
  assert.deepEqual((await uses("box.ts", "  open() {", "open")).lines, ["use.ts:4 open"]);
  assert.deepEqual((await uses("box.ts", "  size() {", "size")).lines, ["box.ts:3 size", "use.ts:6 size"]);
});

test("a property declared in a constructor, or filled by a method written in an object, is found through types", async t => {
  const { uses } = await worktree(t, {
    "service.ts": 'export class Service {\n  constructor(public name: string) {}\n  label() {\n    return this.name;\n  }\n}\n',
    "handlers.ts": "export interface Handlers {\n  save(): number;\n  load: () => number;\n}\n",
    "use.ts": [
      'import { Service } from "./service";',
      'import type { Handlers } from "./handlers";',
      'export const title = new Service("n").name;',
      "export const handlers: Handlers = {",
      "  save() {",
      "    return 1;",
      "  },",
      "  load: () => 2,",
      "};",
    ].join("\n") + "\n",
  });
  assert.deepEqual((await uses("service.ts", "public name", "name")).lines, ["service.ts:4 name", "use.ts:3 name"]);
  assert.deepEqual((await uses("handlers.ts", "save()", "save")).lines, ["use.ts:5 save"]);
  assert.deepEqual((await uses("handlers.ts", "load:", "load")).lines, ["use.ts:8 load"]);
});

test("a use on its definition's line says so, and a local or unexported name is searched for only in its own file", async t => {
  const { path, click, uses } = await worktree(t, {
    "math.ts": [
      "export const double = (x: number) => x * 2;",
      "export const ids = (items: { id: number }[]) => items.map(item => item.id);",
      "export class A { m() { return 1; } n() { return this.m(); } }",
      "export function sum<T>(values: number[], extra?: T) {",
      "  let total = 0;",
      "  for (const value of values) total += value;",
      "  return [total, extra];",
      "}",
      "function half(x: number) { return x / 2; }",
      "export const quarter = (x: number) => half(half(x));",
    ].join("\n") + "\n",
    "other.ts": "export const total = 1;\nexport const T = total;\nexport const half = 0.5;\n",
  });
  for (const [context, name] of [["x * 2", "x"], ["item.id", "item"], ["this.m()", "m"]] as const)
    await assert.rejects(click("math.ts", context, name), new RegExp(`“${name}” is defined on this line`));
  assert.deepEqual((await uses("math.ts", "(x: number)", "x")).lines, ["math.ts:1 x"]);
  assert.deepEqual((await uses("math.ts", "m() { return 1", "m")).lines, ["math.ts:3 m"]);
  for (const [context, name, lines] of [
    ["let total", "total", ["math.ts:6 total", "math.ts:7 total"]], ["sum<T>", "T", ["math.ts:4 T"]],
    ["function half", "half", ["math.ts:10 half,half"]],
  ] as const) {
    const found = await uses("math.ts", context, name);
    assert.deepEqual([found.lines, found.mentioned], [lines, 1]);
  }
  // `submodule.recurse` in the reader's Git config makes Git refuse to search untracked files.
  execFileSync("git", ["config", "submodule.recurse", "true"], { cwd: path, stdio: "pipe" });
  assert.deepEqual((await uses("math.ts", "const double", "double")).lines, []);
});

test("a nested tsconfig that extends another keeps the paths it inherits", async t => {
  const { click } = await worktree(t, {
    "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
    "src/workers/tsconfig.json": '{"extends":"../../tsconfig","compilerOptions":{"strict":true}}',
    "src/lib/helper.ts": "export function helper() {\n  return 1;\n}\n",
    "src/workers/job.ts": 'export { helper } from "@/lib/helper";\n',
    "src/app.ts": 'import { helper } from "./workers/job";\nhelper();\n',
  });
  const found = await click("src/app.ts", "helper();", "helper");
  assert.deepEqual([found.file, found.line], ["src/lib/helper.ts", 1]);
});

test("a function used through require, or re-exported as a default, is searched for under the right names", async t => {
  const { uses } = await worktree(t, {
    "lib/utils.js": "function format(value) {\n  return String(value);\n}\nexports.format = format;\n",
    "app/use.js": 'const utils = require("../lib/utils");\nutils.format(1);\n',
    "app/legacy.ts": 'import utils = require("../lib/utils");\nexport const label = utils.format(2);\n',
    "lib/clean.ts": "function clean(value: string) {\n  return value.trim();\n}\nexport { clean as default };\n",
    "app/clean.ts": 'import tidy from "../lib/clean";\ntidy("a");\n',
    "app/one.ts": "export default 1;\n",
    "app/two.ts": "export default 2;\n",
    "index.ts": "export default function main() {}\n",
    "app/main.ts": 'import main from "..";\nmain();\nexport const pi = Math.PI;\n',
    "lib/trim.ts": "export function trim(value: string) {\n  return value.trim();\n}\n",
    "lib/neat.ts": 'export { trim as default } from "./trim";\n',
    "app/neat.ts": 'import neat from "../lib/neat";\nneat("b");\n',
    "lib/pad/pad.ts": "export function pad(value: string) {\n  return value;\n}\n",
    "lib/pad/index.ts": 'export { pad as default } from "./pad";\n',
    "app/fill.ts": 'import fill from "../lib/pad";\nfill("c");\n',
    "lib/legacy.js": "function legacy(value) {\n  return value;\n}\nexports.default = legacy;\n",
    "app/legacy.js": 'const old = require("../lib/legacy").default;\nold(1);\n',
    "app/interop.ts": 'import dated from "../lib/legacy";\ndated(2);\n',
    "app/picked.js": 'const { default: tidied } = require("../lib/clean");\ntidied("d");\n',
  });
  const format = await uses("lib/utils.js", "function format", "format");
  assert.deepEqual(format.lines, ["app/legacy.ts:2 format", "app/use.js:2 format"]);
  const clean = await uses("lib/clean.ts", "function clean", "clean");
  assert.deepEqual([clean.lines, clean.mentioned], [["app/clean.ts:2 tidy", "app/picked.js:2 tidied"], 3]);
  assert.deepEqual((await uses("lib/trim.ts", "function trim", "trim")).lines, ["app/neat.ts:2 neat"]);
  assert.deepEqual((await uses("lib/pad/pad.ts", "function pad", "pad")).lines, ["app/fill.ts:2 fill"]);
  assert.deepEqual((await uses("lib/legacy.js", "function legacy", "legacy")).lines, ["app/interop.ts:2 dated", "app/legacy.js:2 old"]);
  const main = await uses("index.ts", "function main", "main");
  assert.deepEqual([main.lines, main.mentioned], [["app/main.ts:2 main"], 2]);
});

test("a namespace a barrel re-exports, type-only too, leads to what it holds, however it's imported", async t => {
  const { click, uses } = await worktree(t, {
    "lib/tasks.ts": "export function create() {\n  return 1;\n}\nexport interface Task {\n  id: number;\n}\n",
    "lib/types.ts": 'import type * as models from "./tasks";\nexport type { models };\n',
    "app/typed.ts": 'import type { models } from "../lib/types";\nexport let task: models.Task;\n',
    "lib/index.ts": 'import * as tasks from "./tasks";\nexport { tasks };\nexport * as jobs from "./tasks";\n',
    "lib/outer.ts": 'export { tasks } from "./index";\n',
    "app/named.ts": 'import { tasks } from "../lib";\ntasks.create();\n',
    "app/star.ts": 'import { jobs } from "../lib";\njobs.create();\n',
    "app/chain.ts": 'import { tasks } from "../lib/outer";\ntasks.create();\n',
    "app/nested.ts": 'import * as lib from "../lib";\nlib.tasks.create();\n',
    "app/object.ts": "const tasks = { create() { return 2; } };\ntasks.create();\n",
  });
  for (const file of ["app/named.ts", "app/star.ts", "app/chain.ts", "app/nested.ts"]) {
    const found = await click(file, "create()", "create");
    assert.deepEqual([found.file, found.line], ["lib/tasks.ts", 1], file);
  }
  assert.deepEqual((await uses("lib/tasks.ts", "function create", "create")).lines,
    ["app/chain.ts:2 create", "app/named.ts:2 create", "app/nested.ts:2 create", "app/star.ts:2 create"]);
  const task = await click("app/typed.ts", "models.Task", "Task");
  assert.deepEqual([task.file, task.line], ["lib/tasks.ts", 4]);
  assert.deepEqual((await uses("lib/tasks.ts", "interface Task", "Task")).lines, ["app/typed.ts:2 Task"]);
});

test("a CommonJS barrel leads to the functions of the modules it exports, however it's required or imported", async t => {
  const { click, uses } = await worktree(t, {
    "lib/tasks.js": "function create() {\n  return 1;\n}\nexports.create = create;\n",
    "lib/index.js": 'exports.tasks = require("./tasks");\n',
    "lib/object.js": 'const tasks = require("./tasks");\nmodule.exports = { tasks };\n',
    "lib/hand.js": 'module.exports = require("./index");\nmodule.exports.extra = function extra() {\n  return 3;\n};\n',
    "app/extra.js": 'const { extra, tasks } = require("../lib/hand");\nextra();\ntasks.create();\n',
    "app/whole.js": 'const lib = require("../lib");\nlib.tasks.create();\n',
    "app/destructured.js": 'const { tasks } = require("../lib/object");\ntasks.create();\n',
    "app/hand.js": 'const tasks = require("../lib/hand").tasks;\ntasks.create();\n',
    "app/default.ts": 'import tasks from "../lib/tasks";\ntasks.create();\n',
    "lib/other.js": "exports.tasks = { create() { return 2; } };\n",
    "app/two.js": 'function a() {\n  const { tasks } = require("../lib");\n  return tasks.create();\n}\nfunction b() {\n  const { tasks } = require("../lib/other");\n  return tasks;\n}\nmodule.exports = { a, b };\n',
  });
  for (const file of ["app/default.ts", "app/destructured.js", "app/extra.js", "app/hand.js", "app/two.js", "app/whole.js"]) {
    const found = await click(file, "create()", "create");
    assert.deepEqual([found.file, found.line], ["lib/tasks.js", 1], file);
  }
  assert.deepEqual((await uses("lib/tasks.js", "function create", "create")).lines, [
    "app/default.ts:2 create", "app/destructured.js:2 create", "app/extra.js:3 create", "app/hand.js:2 create", "app/two.js:3 create",
    "app/whole.js:2 create",
  ]);
  const extra = await click("app/extra.js", "extra();", "extra");
  assert.deepEqual([extra.file, extra.line], ["lib/hand.js", 2], "a name the barrel adds to the module it hands over");
});

test("a name destructured from require, or picked from it, leads to the function, renamed or inside a function", async t => {
  const { click, uses } = await worktree(t, {
    "lib/format.js": "function format(value) {\n  return String(value);\n}\nfunction pad(value) {\n  return value;\n}\nmodule.exports = { \"format\": format, pad };\n",
    "app/use.js": 'const { format } = require("../lib/format");\nformat(1);\n',
    "app/rename.js": 'const { format: show } = require("../lib/format");\nshow(2);\n',
    "app/lazy.js": 'function later() {\n  const { format } = require("../lib/format");\n  return format(3);\n}\nmodule.exports = later;\n',
    "app/whole.js": 'const lib = require("../lib/format");\nlib.pad(4);\n',
    "app/picked.js": 'const print = require("../lib/format").format;\nprint(5);\n',
    "lib/index.js": 'exports.format = require("./format").format;\n',
    "app/through.js": 'const { format } = require("../lib");\nformat(6);\n',
    "app/inline.js": 'require("../lib/format").format(7);\n',
  });
  for (const [file, context, name, line] of [
    ["app/use.js", "format(1)", "format", 1], ["app/rename.js", "show(2)", "show", 1],
    ["app/lazy.js", "format(3)", "format", 1], ["app/whole.js", "pad(4)", "pad", 4], ["app/picked.js", "print(5)", "print", 1],
    ["app/through.js", "format(6)", "format", 1], ["app/inline.js", "format(7)", "format", 1],
  ] as const) {
    const found = await click(file, context, name);
    assert.deepEqual([found.file, found.line], ["lib/format.js", line], file);
  }
  assert.deepEqual((await uses("lib/format.js", "function format", "format")).lines, [
    "app/inline.js:1 format", "app/lazy.js:3 format", "app/picked.js:2 print", "app/rename.js:2 show",
    "app/through.js:2 format", "app/use.js:2 format",
  ]);
});

test("a CommonJS export is found under its exported name, and as the whole module", async t => {
  const { click, uses } = await worktree(t, {
    "lib/pad.js": "function pad(value) {\n  return value;\n}\nmodule.exports = pad;\n",
    "lib/format.js": "function format(value) {\n  return String(value);\n}\nmodule.exports = { format };\n",
    "lib/tools.js": 'const { format } = require("./format");\nexports.show = format;\n',
    "app/whole.js": 'const fill = require("../lib/pad");\nfill(1);\n',
    "app/typed.ts": 'import widen = require("../lib/pad");\nwiden(2);\n',
    "app/show.js": 'const { show } = require("../lib/tools");\nshow(3);\n',
    "app/other.js": "function show(value) {\n  return value;\n}\nshow(4);\n",
    "lib/index.js": 'exports.extend = require("./pad");\n',
    "app/through.js": 'const { extend } = require("../lib");\nextend(5);\n',
    "lib/object.js": 'module.exports = { lengthen: require("./pad") };\n',
    "app/object.js": 'const { lengthen } = require("../lib/object");\nlengthen(8);\n',
    "lib/hand.js": 'module.exports = require("./pad");\n',
    "lib/again.js": 'const pad = require("./pad");\nmodule.exports = pad;\n',
    "app/hand.js": 'const grow = require("../lib/hand");\ngrow(6);\n',
    "app/again.ts": 'import stretch from "../lib/again";\nstretch(7);\n',
    "lib/mixed.js": 'import path from "path";\nfunction handler() {\n  return path;\n}\nmodule.exports = { handler };\n',
    "app/route.js": 'const { handler } = require("../lib/mixed");\nhandler();\n',
    "app/mixed.ts": 'import mixed from "../lib/mixed";\nmixed.handler();\n',
    "lib/app.js": "function createApp() {\n  return 1;\n}\nexports = module.exports = createApp;\nexports.version = 1;\n",
    "lib/server.js": "function serve() {\n  return 2;\n}\nmodule.exports = exports = serve;\n",
    "app/start.js": 'const app = require("../lib/app");\nconst serve = require("../lib/server");\napp();\nserve();\n',
    "app/start.ts": 'import make from "../lib/app";\nmake();\n',
  });
  for (const [file, context, name, target] of [
    ["app/whole.js", "fill(1)", "fill", "lib/pad.js"], ["app/typed.ts", "widen(2)", "widen", "lib/pad.js"],
    ["app/show.js", "show(3)", "show", "lib/format.js"], ["app/through.js", "extend(5)", "extend", "lib/pad.js"],
    ["app/hand.js", "grow(6)", "grow", "lib/pad.js"], ["app/again.ts", "stretch(7)", "stretch", "lib/pad.js"],
    ["app/object.js", "lengthen(8)", "lengthen", "lib/pad.js"], ["app/start.js", "app();", "app", "lib/app.js"],
    ["app/start.js", "serve();", "serve", "lib/server.js"], ["app/start.ts", "make();", "make", "lib/app.js"],
  ] as const) {
    const found = await click(file, context, name);
    assert.deepEqual([found.file, found.line], [target, 1], file);
  }
  assert.deepEqual((await uses("lib/pad.js", "function pad", "pad")).lines, [
    "app/again.ts:2 stretch", "app/hand.js:2 grow", "app/object.js:2 lengthen", "app/through.js:2 extend",
    "app/typed.ts:2 widen", "app/whole.js:2 fill",
  ]);
  assert.deepEqual((await uses("lib/format.js", "function format", "format")).lines, ["app/show.js:2 show"]);
  assert.deepEqual((await uses("lib/mixed.js", "function handler", "handler")).lines, ["app/mixed.ts:2 handler", "app/route.js:2 handler"]);
  assert.deepEqual((await uses("lib/app.js", "function createApp", "createApp")).lines, ["app/start.js:3 app", "app/start.ts:2 make"]);
  assert.deepEqual((await uses("lib/server.js", "function serve", "serve")).lines, ["app/start.js:4 serve"]);
});

test("a module required whole that holds names, or is installed, stays on its require line and lists its uses there", async t => {
  const { click, uses } = await worktree(t, {
    ...packages,
    "lib/format.js": "function format(value) {\n  return String(value);\n}\nmodule.exports = { format };\n",
    "app/whole.js": 'const lib = require("../lib/format");\nlib.format(1);\n',
    "app/typed.ts": 'import lib = require("../lib/format");\nlib.format(2);\n',
    "app/plain.js": 'const plain = require("plain");\nplain.run();\n',
    "lib/hand.js": 'module.exports = require("plain");\n',
    "app/hand.js": 'const plain = require("../lib/hand");\nplain.run();\n',
  });
  for (const [file, context, name] of [
    ["app/whole.js", "lib.format", "lib"], ["app/typed.ts", "lib.format", "lib"], ["app/plain.js", "plain.run", "plain"],
    ["app/hand.js", "plain.run", "plain"],
  ] as const) {
    const found = await click(file, context, name);
    assert.deepEqual([found.file, found.line], [file, 1], file);
    assert.deepEqual((await uses(file, `${name} = require`, name)).lines, [`${file}:2 ${name}`], file);
  }
  for (const file of ["app/plain.js", "app/hand.js"]) {
    const run = await click(file, "plain.run", "run");
    assert.deepEqual([run.file, run.line], ["node_modules/plain/lib/index.js", 4], file);
  }
});

test("TypeScript's export = leads where module.exports does", async t => {
  const { click, uses } = await worktree(t, {
    "lib/tasks.ts": "function create() {\n  return 1;\n}\nfunction remove() {\n  return 2;\n}\nexport = { create, drop: remove };\n",
    "app/ns.ts": 'import tasks = require("../lib/tasks");\ntasks.create();\ntasks.drop();\n',
    "app/default.ts": 'import tasks from "../lib/tasks";\ntasks.create();\n',
    "app/named.ts": 'import { create, drop } from "../lib/tasks";\ncreate();\ndrop();\n',
    "app/use.js": 'const { create } = require("../lib/tasks");\ncreate();\n',
  });
  for (const [file, context, name, line] of [
    ["app/ns.ts", "tasks.create", "create", 1], ["app/ns.ts", "tasks.drop", "drop", 4], ["app/default.ts", "tasks.create", "create", 1],
    ["app/named.ts", "create();", "create", 1], ["app/named.ts", "drop();", "drop", 4], ["app/use.js", "create();", "create", 1],
  ] as const) {
    const found = await click(file, context, name);
    assert.deepEqual([found.file, found.line], ["lib/tasks.ts", line], `${name} in ${file}`);
  }
  assert.deepEqual((await uses("app/ns.ts", "tasks = require", "tasks")).lines, ["app/ns.ts:2 tasks", "app/ns.ts:3 tasks"]);
  assert.deepEqual((await uses("lib/tasks.ts", "function create", "create")).lines,
    ["app/default.ts:2 create", "app/named.ts:2 create", "app/ns.ts:2 create", "app/use.js:2 create"]);
  assert.deepEqual((await uses("lib/tasks.ts", "function remove", "remove")).lines, ["app/named.ts:3 drop", "app/ns.ts:3 drop"]);
});

test("mentions only types can place are checked first where the definition's module is named", async t => {
  const fillers = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`a/${i}.ts`, "export const empty = Object.create(null);\n"]));
  const { uses } = await worktree(t, {
    ...fillers,
    "lib/tasks.ts": "export class Tasks {\n  create() {\n    return 1;\n  }\n}\n",
    "z/use.ts": 'import { Tasks } from "../lib/tasks";\nnew Tasks().create();\n',
  });
  assert.deepEqual((await uses("lib/tasks.ts", "create() {", "create")).lines, ["z/use.ts:2 create"]);
});

test("a name too common to search every file is searched first where its module is named", async t => {
  const fillers = Object.fromEntries(Array.from({ length: 401 }, (_, i) => [`a/${i}.ts`, "// create\n"]));
  const { uses } = await worktree(t, {
    ...fillers,
    "lib/tasks.ts": "export function create() {}\n",
    "z/use.ts": 'import * as tasks from "../lib/tasks";\ntasks.create();\n',
  });
  const create = await uses("lib/tasks.ts", "function create", "create");
  assert.deepEqual([create.lines, create.searched, create.mentioned], [["z/use.ts:2 create"], 400, 403]);
});

test("each side of the comparison lists the uses in its own version", async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "references-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
  git("init", "-b", "main");
  await writeFile(join(path, "lib.ts"), 'export function greet() {\n  return "hi";\n}\n');
  await writeFile(join(path, "a.ts"), 'import { greet } from "./lib";\ngreet();\n');
  git("add", ".");
  git("-c", "user.name=Reader", "-c", "user.email=test@example.test", "commit", "-m", "Base");
  await writeFile(join(path, "a.ts"), "export {};\n");
  await writeFile(join(path, "b.ts"), 'import { greet } from "./lib";\nexport const b = greet();\n');
  const version = (await comparison(path, "main", "working")).version;
  const lines = async (side: string) => {
    const found = await functionDefinition(path, "main", "working", side, "lib.ts", 1, 16, "greet", version);
    return "references" in found ? found.references.map(({ file, line }) => `${file}:${line}`) : found.file;
  };
  assert.deepEqual(await lines("old"), ["a.ts:2"]);
  assert.deepEqual(await lines("new"), ["b.ts:2"]);
  git("add", "b.ts");
  const staged = await functionDefinition(path, "main", "staged", "new", "lib.ts", 1, 16, "greet", (await comparison(path, "main", "staged")).version);
  assert.ok("references" in staged);
  assert.deepEqual(staged.references.map(({ file, line }) => `${file}:${line}`), ["a.ts:2", "b.ts:2"], "the index keeps a.ts as committed");
});

test("a file's uses show the lines around them, as blocks that share touching lines and drop the indent they share", () => {
  const use = (line: number, text: string, marks: [number, number][], before?: string, after?: string) =>
    ({ file: "a.ts", line, text, marks, before, after });
  const blocks = (references: Reference[], lead?: number) => referenceBlocks(references, lead).map(rows => rows.map(({ line, parts, reference }) =>
    `${line}${reference ? ">" : " "}${parts.map(part => part.marked ? `[${part.text}]` : part.text).join("")}`));
  assert.deepEqual(blocks([
    use(1, "format(a);", [[0, 6]], undefined, "format(b);"),
    use(2, "format(b);", [[0, 6]], "format(a);", "if (c) {"),
    use(4, "  format(c);", [[2, 8]], "if (c) {", "}"),
    use(9, "    return format(d);", [[11, 17]], "", "  }"),
  ]), [
    ["1>[format](a);", "2>[format](b);", "3 if (c) {", "4>  [format](c);", "5 }"],
    ["8 ", "9>  return [format](d);", "10 }"],
  ]);
  assert.deepEqual(blocks([use(1, "    return format(format(value));", [[11, 17], [18, 24]])]), [["1>return [format]([format](value));"]]);
  // A use far along its line starts after a space a little before it, or at the use when there's none.
  const long = "      " + "x".repeat(60);
  assert.deepEqual(blocks([use(5, long + " + format(a)", [[69, 75]], "    {", "    }")], 10), [["4 {", "5>…+ [format](a)", "6 }"]]);
  assert.deepEqual(blocks([use(5, long + "+format(a)", [[67, 73]])], 10), [["5>…[format](a)"]]);
  const reference = (file: string, line: number) => ({ file, line, text: "", marks: [] });
  assert.deepEqual(referenceFiles([reference("b.ts", 1), reference("b.ts", 3), reference("a.ts", 2)])
    .map(([file, lines]) => [file, lines.map(({ line }) => line)]), [["b.ts", [1, 3]], ["a.ts", [2]]]);
});
