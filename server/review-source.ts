import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { comparison, fileDiff, git, gitBlobs, MAX_PATCH, WHOLE_FILE } from "./git.ts";
import type { Mode } from "../src/types.ts";

const browsable = (name: string) => name.length > 0 &&
  name.split("/").every(part => part && ![".", "..", ".git", "node_modules"].includes(part));
export const sourceHash = (text: string) => createHash("sha256").update(text).digest("hex");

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
  const read = async (file: string) => {
    if (!files.has(file)) throw new Error("File is outside the comparison.");
    const object = revision ? revision + ":" + file : staged ? ":0:" + file : "";
    if (object && Number(await git(source.path, ["cat-file", "-s", object])) > MAX_PATCH) throw new Error("This file is too large to preview.");
    const text = object ? await git(source.path, ["cat-file", "blob", object]) : await localFile(file);
    if (text.includes("\0")) throw new Error("Binary files have no text preview.");
    return text;
  };
  // Files that couldn't be read are left out.
  const readMany = async (wanted: string[]) => {
    const list = wanted.filter(file => files.has(file) && !file.includes("\n"));
    const texts = new Map<string, string>();
    const keep = (file: string, text?: string) => { if (text !== undefined && !text.includes("\0")) texts.set(file, text); };
    if (revision || staged) {
      const blobs = await gitBlobs(source.path, list.map(file => (revision ? revision + ":" : ":0:") + file), MAX_PATCH);
      list.forEach((file, index) => keep(file, blobs[index]?.toString("utf8")));
    } else {
      for (let i = 0; i < list.length; i += 16)
        await Promise.all(list.slice(i, i + 16).map(file => localFile(file).then(text => keep(file, text), () => {})));
    }
    return texts;
  };
  // The files of this version that contain `word`, as a whole word when it is one.
  const search = async (word: string) => {
    const where = revision ? [] : staged ? ["--cached"] : ["--untracked"];
    // `submodule.recurse` in the reader's Git config would refuse --untracked.
    const args = ["grep", "--no-color", "--no-recurse-submodules", "-I", "-l", "-z", "-F", ...(/^\w+$/.test(word) ? ["-w"] : []), ...where,
      "-e", word, ...(revision ? [revision] : []), "--"];
    const found = await git(source.path, args).catch((error: { code?: number }) => {
      if (error.code === 1) return "";
      throw error;
    });
    return found.split("\0").filter(Boolean).map(name => revision ? name.slice(revision.length + 1) : name).filter(name => files.has(name));
  };
  const editorTarget = async (file: string, text: string) =>
    (await localFile(file).catch(() => null)) === text ? sourceHash(text) : null;
  const changes = source.files.filter(file => browsable(file.path));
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
