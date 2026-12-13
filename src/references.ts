import type { ChangedFile } from "./types";

/** A line that uses a definition, each use marked by its start and end, with the lines around it when the file has them. */
export type Reference = { file: string; line: number; text: string; marks: [number, number][]; before?: string; after?: string };
export type References = {
  name: string; calls: boolean; references: Reference[]; mentioned: number; searched: number; changes: ChangedFile[];
};
type Part = { text: string; marked: boolean };

// The server sends references grouped by file already, in reading order.
export function referenceFiles(references: Reference[]) {
  const files = new Map<string, Reference[]>();
  for (const reference of references) files.set(reference.file, [...files.get(reference.file) ?? [], reference]);
  return [...files];
}

// One file's uses, each with the line above and below it, as blocks of consecutive lines: uses whose lines touch
// share a block, so no line shows twice. A block drops the indent its lines share. A use far along its line starts
// a little before it instead.
export function referenceBlocks(references: Reference[], lead = 40) {
  type Row = { line: number; text: string; marks: [number, number][]; reference?: Reference };
  const blocks: Row[][] = [];
  for (const reference of references) {
    const { line, text, marks, before, after } = reference;
    const rows: Row[] = [
      ...before === undefined ? [] : [{ line: line - 1, text: before, marks: [] }],
      { line, text, marks, reference },
      ...after === undefined ? [] : [{ line: line + 1, text: after, marks: [] }],
    ];
    const block = blocks.at(-1);
    if (!block || rows[0].line > block[block.length - 1].line + 1) {
      blocks.push(rows);
      continue;
    }
    for (const row of rows) {
      const last = block[block.length - 1];
      if (row.line > last.line) block.push(row);
      else if (row.reference) block[block.length - 1 - (last.line - row.line)] = row;
    }
  }
  return blocks.map(rows => {
    const indent = Math.min(...rows.filter(row => row.text.trim()).map(row => row.text.length - row.text.trimStart().length));
    return rows.map(({ line, text, marks, reference }) => {
      const first = marks[0]?.[0] ?? 0;
      let from = Math.max(indent, first - lead);
      // A cut line starts after a space, not partway into a word.
      if (from > indent) {
        const space = text.indexOf(" ", from);
        from = space !== -1 && space < first ? space + 1 : first;
      }
      const parts: Part[] = from > indent ? [{ text: "…", marked: false }] : [];
      let at = from;
      for (const [start, end] of marks) {
        if (start < at) continue;
        if (start > at) parts.push({ text: text.slice(at, start), marked: false });
        parts.push({ text: text.slice(start, end), marked: true });
        at = end;
      }
      if (at < text.length) parts.push({ text: text.slice(at), marked: false });
      return { line, parts, reference };
    });
  });
}
