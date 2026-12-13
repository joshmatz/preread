import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { blobReader, comparison, fileDiff, git, MAX_PATCH, treeBlobs, WHOLE_FILE } from "./git.ts";
import { scripts } from "./package-definitions.ts";
import type { Mode } from "../src/types.ts";

const browsable = (name: string) => name.length > 0 &&
  name.split("/").every(part => part && ![".", "..", ".git", "node_modules"].includes(part));
export const sourceHash = (text: string) => createHash("sha256").update(text).digest("hex");

// Each commit's script files, read through one Git process and searched in memory: `git grep` inflates every blob
// on each search, and in a worktree also walks every folder. The last two commits used stay loaded for 10 minutes.
type Loaded = { blobs: Promise<Map<string, Buffer>>; idle?: NodeJS.Timeout };
const loaded = new Map<string, Loaded>();
const forget = (key: string, entry: Loaded) => {
  clearTimeout(entry.idle);
  if (loaded.get(key) === entry) loaded.delete(key);
};
function commitScripts(path: string, commit: string) {
  const key = path + "\0" + commit;
  let entry = loaded.get(key);
  if (!entry) {
    const created: Loaded = entry = { blobs: treeBlobs(path, commit, file => browsable(file) && scripts.test(file), MAX_PATCH) };
    created.blobs.catch(() => forget(key, created));
  }
  const used = entry;
  loaded.delete(key);
  loaded.set(key, used);
  clearTimeout(used.idle);
  used.idle = setTimeout(() => forget(key, used), 10 * 60_000).unref();
  for (const [older, entry] of [...loaded].slice(0, -2)) forget(older, entry);
  return used.blobs;
}
const wordByte = (byte?: number) => byte !== undefined && (byte === 95 || byte >= 48 && byte <= 57 || byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122);
// As `git grep -w` matches: no letter, digit or underscore touches either end.
function mentions(data: Buffer, pattern: Buffer, whole: boolean) {
  for (let at = data.indexOf(pattern); at !== -1; at = data.indexOf(pattern, at + 1))
    if (!whole || !wordByte(data[at - 1]) && !wordByte(data[at + pattern.length])) return true;
  return false;
}

export async function reviewSource({ path, base, mode, side, version }: {
  path: string; base: string; mode: Mode; side: string; version: string;
}) {
  if (side !== "old" && side !== "new") throw new Error("Unknown comparison side.");
  const source = await comparison(path, base, mode);
  if (source.version !== version) throw new Error("The comparison changed. Refresh the review and try again.");
  const revision = side === "old" ? source.mergeBase : mode === "branch" ? source.head : "";
  const staged = !revision && mode === "staged";
  const args = revision ? ["ls-tree", "-rz", "--name-only", revision]
    : ["ls-files", "-z", "--cached", ...(staged ? [] : ["--others", "--exclude-standard"])];
  const files = new Set((await git(source.path, args)).split("\0").filter(browsable));
  const localFile = async (file: string) => {
    if (!files.has(file)) throw new Error("File is outside the comparison.");
    const absolute = resolve(source.path, file);
    if (await realpath(absolute) !== absolute) throw new Error("Linked files cannot be opened here.");
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_PATCH) throw new Error("This file is too large or has no text preview.");
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  };
  const blobs = blobReader(source.path);
  const read = async (file: string) => {
    if (!files.has(file)) throw new Error("File is outside the comparison.");
    const object = revision ? revision + ":" + file : staged ? ":0:" + file : "";
    const blob = object ? await blobs(object, MAX_PATCH) : undefined;
    if (object && !blob) throw new Error("Git could not read the file.");
    if (blob && !blob.data) throw new Error("This file is too large to preview.");
    const text = blob?.data ? blob.data.toString("utf8") : await localFile(file);
    if (text.includes("\0")) throw new Error("Binary files have no text preview.");
    return text;
  };
  const changes = source.files.filter(file => browsable(file.path));
  let current: Promise<Map<string, Buffer>> | undefined;
  // This version's script files: a commit's, with the worktree's or the index's changes on top. Binary ones are left out.
  const scriptFiles = () => current ??= (async () => {
    const contents = new Map(await commitScripts(source.path, revision || source.mergeBase));
    if (!revision) {
      for (const change of changes) {
        if (change.status === "R" && change.oldPath) contents.delete(change.oldPath);
        contents.delete(change.path);
      }
      // A video segment named `.ts` is binary, which the comparison already found without keeping its contents.
      const changed = changes.filter(change => change.status !== "D" && !change.binary && scripts.test(change.path)).map(change => change.path);
      for (let i = 0; i < changed.length; i += 16) await Promise.all(changed.slice(i, i + 16).map(async file => {
        const data = staged ? (await blobs(":0:" + file, MAX_PATCH))?.data : await localFile(file).then(text => Buffer.from(text), () => undefined);
        if (data) contents.set(file, data);
      }));
    }
    for (const [file, data] of contents) if (data.includes(0)) contents.delete(file);
    return contents;
  })();
  // Script files that couldn't be read are left out, and so is every other file.
  const readMany = async (wanted: string[]) => {
    const all = await scriptFiles();
    const texts = new Map<string, string>();
    for (const file of wanted) {
      const data = files.has(file) ? all.get(file) : undefined;
      if (data) texts.set(file, data.toString("utf8"));
    }
    return texts;
  };
  // The script files of this version that contain `word`, as a whole word when it is one.
  const search = async (word: string) => {
    const pattern = Buffer.from(word);
    const whole = /^\w+$/.test(word);
    const found: string[] = [];
    for (const [file, data] of await scriptFiles()) if (files.has(file) && mentions(data, pattern, whole)) found.push(file);
    return found;
  };
  const editorTarget = async (file: string, text: string) =>
    (await localFile(file).catch(() => null)) === text ? sourceHash(text) : null;
  // A renamed file's old path shows the rename; a copy leaves its source unchanged.
  const diff = async (file: string) => {
    const change = changes.find(entry => side === "old"
      ? (entry.status === "R" ? entry.oldPath : entry.path) === file && !["A", "?", "C"].includes(entry.status)
      : entry.path === file && entry.status !== "D");
    if (!change) return undefined;
    const { patch, binary, tooLarge } = await fileDiff(source.path, base, mode, change.path, source, WHOLE_FILE);
    return binary || tooLarge || !/^@@ /m.test(patch) ? undefined : { patch, path: change.path, oldPath: change.oldPath };
  };
  return { files, changes, read, readMany, search, localFile, editorTarget, diff, root: source.path };
}
