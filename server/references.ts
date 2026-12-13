import { posix } from "node:path";
import ts from "typescript";
import type { Reference } from "../src/references.ts";
import type { RepositoryNames, ReviewSource } from "./definitions.ts";
import {
  assignedTo, assignedValue, commonJs, dotted, exportsProperty, exportsWhole, identifierAt, lineOf, moduleExports, requireBinding,
  requireSpec, typedAt,
} from "./package-definitions.ts";

// A common name stops the search here, and the reader is told how far it got.
const SEARCH_FILES = 400;
const TYPED_FILES = 40;
type Mention = { file: string; pos: number; name: string };

// Where the name clicked at `clicked`, which `file` defines on `line`, is used: every name in this version of the
// worktree whose ⌘-click lands on that line. Git finds the files that mention it, and each mention is followed the
// way ⌘-click follows it. Imports and exports, CommonJS ones too, aren't uses, but one that renames the definition adds
// its new name to the search.
export async function usesOf(source: ReviewSource, names: RepositoryNames, file: string, line: number, clicked: number, name: string) {
  const { ast } = await names.compile(file);
  const declaration = identifierAt(ast, clicked, name)?.parent;
  if (!declaration) throw new Error(`No definition found for “${name}”.`);
  let defaultExport = exportsDefault(ast, declaration, name);
  const isMember = member(declaration);
  // A name inside `declare global` or `declare module "…"` belongs to every file.
  const modular = (ts.isExternalModule(ast) || commonJs.test(ast.text)) && !ts.findAncestor(declaration, node => ts.isModuleDeclaration(node)
    && (ts.isStringLiteral(node.name) || !!(node.flags & ts.NodeFlags.GlobalAugmentation)));
  // A type parameter, a name declared inside a function, or one its module doesn't export can't be used from
  // another file.
  const local = ts.isTypeParameterDeclaration(declaration) || !isMember
    && (!!ts.findAncestor(declaration.parent, ts.isFunctionLike) || modular && !exported(ast, declaration, name));
  // Another file can use a module's own name only where it imports or requires it.
  const scoped = !isMember && !local && modular;
  const lands = (found?: { file: string; line: number }) => found?.file === file && found.line === line;

  const found = new Map<string, Reference>();
  const lines = new Map<string, string[]>();
  const record = async ({ file: at, pos, name: word }: Mention) => {
    const { text, ast } = await names.compile(at);
    let rows = lines.get(at);
    if (!rows) {
      lines.set(at, rows = text.split("\n").map(row => row.trimEnd()));
      if (text.endsWith("\n")) rows.pop();
    }
    const number = lineOf(ast, pos);
    const start = text.lastIndexOf("\n", pos - 1) + 1;
    const key = at + ":" + number;
    const reference = found.get(key)
      ?? { file: at, line: number, text: rows[number - 1], marks: [], before: rows[number - 2], after: rows[number] };
    reference.marks.push([pos - start, pos - start + word.length]);
    found.set(key, reference);
  };
  // Mentions only types can place, such as `box.open()`, checked together once the search is done.
  const untyped: Mention[] = [];
  const settle = async (mention: Mention, typed: boolean) => {
    const result = await names.resolve(mention.file, mention.pos, mention.name).catch(() => undefined);
    if (lands(result?.found)) await record(mention);
    else if (!result?.found && typed) untyped.push(mention);
  };
  const leadsHere = async (at: string, alias: ts.Identifier) =>
    lands((await names.resolve(at, alias.getStart(), alias.text).catch(() => undefined))?.found);

  const words = [name];
  const module = moduleName(file);
  if (defaultExport && module && module !== name) words.push(module);
  // Only a file that names the definition's module, in an import path, can import it.
  const naming = /^\w+$/.test(module) ? new RegExp(`\\b${module}\\b`) : { test: (text: string) => text.includes(module) };
  const namesModule = (at: string) => names.read(at).then(text => naming.test(text), () => false);
  // More files than a budget allows: the definition's own file first, then the files that also name its module.
  // `tasks.create()` is among the few files that mention `tasks`, not the many that say `create`.
  const nearFirst = async (hits: string[]) => {
    await names.preload(hits);
    const near = new Set<string>();
    for (const hit of hits) if (await namesModule(hit)) near.add(hit);
    return hits.sort((a, b) => Number(b === file) - Number(a === file) || Number(near.has(b)) - Number(near.has(a)));
  };
  const mentioned = new Set<string>();
  const read = new Set<string>();
  const skipped = new Set<string>();
  const scanned = new Set<string>();
  const scannedFiles = new Set<string>();
  const defaultsRead = new Set<string>();
  for (let index = 0; index < words.length && index < 8; index++) {
    const hits = local ? [file] : await source.search(words[index]);
    for (const hit of hits) mentioned.add(hit);
    const fresh = hits.filter(hit => !read.has(hit));
    const room = Math.max(0, SEARCH_FILES - read.size);
    if (fresh.length > room) await nearFirst(fresh);
    for (const hit of fresh.slice(room)) skipped.add(hit);
    await names.preload(fresh.slice(0, room));
    for (const hit of fresh.slice(0, room)) read.add(hit);
    for (const hit of hits) if (read.has(hit)) await scan(hit, words[index]);
  }

  async function scan(at: string, word: string) {
    const key = at + "\0" + word;
    if (scanned.has(key)) return;
    scanned.add(key);
    const compiled = await names.compile(at).catch(() => undefined);
    if (!compiled) return;
    scannedFiles.add(at);
    const { ast } = compiled;
    const tokens = identifiers(ast, word);
    const named = !scoped || at === file || tokens.some(importsAs);
    let bound: ReturnType<typeof bindings> | undefined;
    const namespaces = new Map<ts.Node, Promise<string | undefined>>();
    // Whether an import of the name is a module, as a barrel's `export { tasks }` can make it.
    const namespace = async (nodes: ts.Node[] = []) => {
      for (const node of nodes) {
        let found = namespaces.get(node);
        if (!found) namespaces.set(node, found = names.boundModule(at, node).catch(() => undefined));
        if (await found) return true;
      }
      return false;
    };
    for (const token of tokens) {
      const pos = token.getStart(ast);
      if (at === file && pos === clicked) continue;
      const parent = token.parent;
      // `import { format as show }`, `const { format: show } = require(…)` and `const show = require(…).format` put the
      // uses under `show` in this file; `export { format as show }`, everywhere.
      const renamed = (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isBindingElement(parent) && requireBinding(parent))
        && parent.propertyName === token ? parent.name
        : ts.isPropertyAccessExpression(parent) && ts.isVariableDeclaration(parent.parent) && requireBinding(parent.parent) ? parent.parent.name
        : undefined;
      if (renamed) {
        if (!ts.isIdentifier(renamed)) continue;
        if (ts.isExportSpecifier(parent)) await passOn(at, renamed.text, renamed);
        else if (await leadsHere(at, renamed)) await scan(at, renamed.text);
        continue;
      }
      // `export default Card`, `module.exports = Card` and `exports.show = require("./format").format` pass the value on.
      const exportedAs = ts.isExportAssignment(parent) ? "default"
        : commonJsExported(ts.isPropertyAccessExpression(parent) && parent.name === token && requireSpec(parent.expression) ? parent : token);
      if (exportedAs !== undefined) {
        await passOn(at, exportedAs, token);
        continue;
      }
      if (plumbing(token) || declares(token)) continue;
      // Without types, ⌘-click follows a name after a dot only out of a module: `lib.format()` after `import * as lib`
      // or `require`, or `tasks.create()` when a barrel re-exports `tasks`. So `prisma.task.create()` can't reach a
      // function. Types reach members through any dot, and a function through a module that `require` loads.
      const left = dotted(token);
      let typed = isMember;
      if (!isMember && left) {
        const head = leftmost(left);
        const { modules, imported } = bound ??= bindings(ast);
        if (ts.isIdentifier(head) && modules.has(head.text)) typed = left === head;
        else if (!requireSpec(head) && (!ts.isIdentifier(head) || !await namespace(imported.get(head.text)))) continue;
      } else if (!isMember && !named) continue;
      await settle({ file: at, pos, name: word }, typed);
    }
    if (defaultExport) await readDefaults(at);
  }

  // Only a file that names this module in a path, or passes on a default it imports, can hand on this default, as
  // `export { default } from "./Card"` does.
  async function passesOn(target?: string) {
    return !!target && (target === file || await names.read(target).then(text => naming.test(text) || passesDefault.test(text), () => false));
  }

  // A default export can be imported under any name.
  async function readDefaults(at: string) {
    if (defaultsRead.has(at)) return;
    defaultsRead.add(at);
    const { ast } = await names.compile(at);
    for (const statement of ast.statements) {
      // `module.exports = require("./Card")`, `exports.Tile = require("./Card")` and `module.exports = { Tile: require("./Card") }`.
      for (const value of assignedValues(statement)) {
        const spec = requireSpec(value);
        const exportedAs = spec && commonJsExported(value);
        if (spec && exportedAs !== undefined && await passesOn(await names.importTarget(at, spec))) await passOn(at, exportedAs);
      }
      if (ts.isImportDeclaration(statement)) {
        const { name: local, namedBindings } = statement.importClause ?? {};
        // `import Tile from …` and `import { default as Tile } from …`.
        const aliases = [local, ...namedBindings && ts.isNamedImports(namedBindings)
          ? namedBindings.elements.filter(element => element.propertyName?.text === "default").map(element => element.name) : []]
          .filter(alias => !!alias && !words.includes(alias.text)) as ts.Identifier[];
        const target = aliases.length ? await names.importTarget(at, statement.moduleSpecifier) : undefined;
        if (await passesOn(target)) for (const alias of aliases) if (target === file || await leadsHere(at, alias)) await scan(at, alias.text);
      }
      if (!ts.isExportDeclaration(statement) || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
      // `export { default as Panel }` and `export { default }`.
      for (const element of statement.exportClause.elements) {
        if ((element.propertyName ?? element.name).text === "default" && ts.isIdentifier(element.name)) await passOn(at, element.name.text, element.name);
      }
    }
    // `const show = require("./format")`, `const show = require("./format").default` and `const { default: show } = require(…)`.
    const { modules, imported } = bindings(ast);
    for (const [alias, nodes] of [...modules, ...imported]) {
      if (words.includes(alias)) continue;
      for (const node of nodes) {
        const required = requireBinding(node);
        if (!required || required.exported !== "export=" && required.exported !== "default"
          || !await passesOn(await names.importTarget(at, required.spec))) continue;
        await scan(at, alias);
        break;
      }
    }
  }

  // A file that exports the definition as `exported`, where ⌘-click on `token` leads here, adds that name to the
  // search. Its default is imported under any name, so its module name is searched instead: searching for `default`
  // would read every file that exports one.
  async function passOn(at: string, exported: string, token?: ts.Identifier) {
    const word = exported === "default" ? moduleName(at) : exported;
    // A barrel's module name can already be searched for, as `Button/index.ts` making `Button` its default is.
    const firstDefault = exported === "default" && !defaultExport;
    if (!word || words.includes(word) && !firstDefault || token && !await leadsHere(at, token)) return;
    if (!words.includes(word)) words.push(word);
    if (!firstDefault) return;
    defaultExport = true;
    // Files read before now may import the default under another name.
    for (const seen of [...scannedFiles]) await readDefaults(seen);
  }

  if (untyped.length) {
    const files = [...new Set(untyped.map(mention => mention.file))];
    if (files.length > TYPED_FILES) await nearFirst(files);
    const checked = new Set(files.slice(0, TYPED_FILES));
    for (const unchecked of files.slice(TYPED_FILES)) skipped.add(unchecked);
    const mentions = untyped.filter(mention => checked.has(mention.file));
    const located = typedAt(source.root, mentions, await names.nearby([...checked], 60 + 4 * checked.size));
    for (const [index, mention] of mentions.entries()) if (lands(located[index])) await record(mention);
  }

  const order = new Intl.Collator(undefined, { numeric: true });
  const references = [...found.values()]
    .sort((a, b) => Number(b.file === file) - Number(a.file === file) || order.compare(a.file, b.file) || a.line - b.line);
  for (const reference of references) reference.marks.sort((a, b) => a[0] - b[0]);
  return {
    name, calls: callable(declaration) && !/^[A-Z]/.test(name), references,
    mentioned: mentioned.size, searched: mentioned.size - skipped.size, changes: source.changes,
  };
}

function identifiers(ast: ts.SourceFile, word: string) {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (node.text === word) found.push(node);
    } else node.forEachChild(visit);
  };
  visit(ast);
  return found;
}

// The name a dotted chain starts from: `lib` in `lib.tasks.create`.
const leftmost = (node: ts.Node): ts.Node => ts.isPropertyAccessExpression(node) ? leftmost(node.expression)
  : ts.isQualifiedName(node) ? leftmost(node.left) : node;

// Names bound to a whole module, by `import * as lib`, `const lib = require(…)` or a namespace the file declares,
// and names imported one at a time, which a barrel can still have made a module.
function bindings(ast: ts.SourceFile) {
  const modules = new Map<string, ts.Node[]>();
  const imported = new Map<string, ts.Node[]>();
  // Each function can bind the name again.
  const add = (bound: Map<string, ts.Node[]>, name: string, node: ts.Node) => bound.set(name, [...bound.get(name) ?? [], node]);
  const take = (node: ts.ImportEqualsDeclaration | ts.VariableDeclaration | ts.BindingElement) => {
    const required = requireBinding(node);
    if (required && ts.isIdentifier(node.name)) add(required.exported === "export=" ? modules : imported, node.name.text, node);
  };
  for (const statement of ast.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause) {
      const { name, namedBindings } = statement.importClause;
      if (name) add(imported, name.text, statement.importClause);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) add(modules, namedBindings.name.text, namedBindings);
      else if (namedBindings) for (const element of namedBindings.elements) add(imported, element.name.text, element);
    } else if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name)) add(modules, statement.name.text, statement);
    else if (ts.isImportEqualsDeclaration(statement)) take(statement);
  }
  // `require` can sit anywhere, even in a function.
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) take(node);
    node.forEachChild(visit);
  };
  if (/\brequire\s*\(/.test(ast.text)) visit(ast);
  return { modules, imported };
}

// The file binds the name from another module: `import { format }` or `const { format } = require(…)`.
const importsAs = (token: ts.Identifier) => {
  const parent = token.parent;
  return (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isImportEqualsDeclaration(parent)
    || (ts.isBindingElement(parent) || ts.isVariableDeclaration(parent)) && !!requireBinding(parent)) && parent.name === token;
};

// Imports and exports only pass a name along.
const plumbing = ({ parent }: ts.Identifier) => ts.isImportSpecifier(parent) || ts.isImportClause(parent)
  || ts.isNamespaceImport(parent) || ts.isImportEqualsDeclaration(parent) || ts.isExportSpecifier(parent)
  || ts.isBindingElement(parent) && !!requireBinding(parent);

// The name a CommonJS file exports `value` under: `format` for `module.exports = { format }`, `show` for
// `exports.show = format`, and `default` for `module.exports = format`.
function commonJsExported(value: ts.Expression) {
  const parent = value.parent;
  const property = ts.isShorthandPropertyAssignment(parent) ? parent.name
    : ts.isPropertyAssignment(parent) && parent.initializer === value && (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))
      ? parent.name : undefined;
  if (exportsWhole(property ? parent.parent : value)) return property ? property.text : "default";
  return property ? undefined : assignedTo(value).map(exportsProperty).find(name => name !== undefined);
}

// What a statement such as `exports.a = …` or `module.exports = { a: … }` assigns.
function assignedValues(statement: ts.Statement): ts.Expression[] {
  const value = assignedValue(statement);
  return !value ? [] : ts.isObjectLiteralExpression(value) ? value.properties.flatMap(p => ts.isPropertyAssignment(p) ? [p.initializer] : []) : [value];
}

// Another module can import the name: it's declared with `export`, exported by an `export` statement, or in a file
// that assigns CommonJS exports or TypeScript's `export = { … }`, which this doesn't read.
function exported(ast: ts.SourceFile, declaration: ts.Node, name: string) {
  if (!ts.isExternalModule(ast) || commonJs.test(ast.text)) return true;
  if (ts.getCombinedModifierFlags(declaration as ts.Declaration) & ts.ModifierFlags.Export) return true;
  return ast.statements.some(statement => ts.isExportAssignment(statement)
      && (ts.isIdentifier(statement.expression) ? statement.expression.text === name : !!statement.isExportEquals)
    || ts.isExportDeclaration(statement) && !statement.moduleSpecifier && !!statement.exportClause
      && ts.isNamedExports(statement.exportClause) && statement.exportClause.elements.some(e => (e.propertyName ?? e.name).text === name));
}

// Another declaration of the name, such as an overload or a method that implements it. A key, a prop, a method
// written in an object or a destructured name fills or reads the property instead.
const declarations = new Set([
  ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.ClassDeclaration, ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration, ts.SyntaxKind.EnumDeclaration, ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.Parameter, ts.SyntaxKind.TypeParameter, ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.PropertySignature, ts.SyntaxKind.MethodDeclaration, ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor, ts.SyntaxKind.EnumMember, ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ClassExpression,
]);
const declares = (token: ts.Identifier) => declarations.has(token.parent.kind)
  && ts.getNameOfDeclaration(token.parent as ts.Declaration) === token && !ts.isObjectLiteralExpression(token.parent.parent);

// A property, method, key or prop is reached through a value's type, which following imports can't see.
const member = (node: ts.Node) => ts.isClassElement(node) || ts.isTypeElement(node) || ts.isObjectLiteralElementLike(node)
  || ts.isEnumMember(node) || ts.isBindingElement(node) || ts.isJsxAttribute(node)
  || ts.isParameterPropertyDeclaration(node, node.parent);

function callable(node: ts.Node) {
  if (ts.isGetAccessor(node) || ts.isSetAccessor(node)) return false;
  if (ts.isFunctionLike(node)) return true;
  let value = ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) ? node.initializer : undefined;
  // `useCallback(() => …)` and `debounce(function () { … })` are still functions.
  if (value && ts.isCallExpression(value)) value = value.arguments[0];
  return !!value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value));
}

function exportsDefault(ast: ts.SourceFile, declaration: ts.Node, name: string) {
  if (ts.canHaveModifiers(declaration) && ts.getModifiers(declaration)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) return true;
  return ast.statements.some(statement => {
    // `export = format` and `module.exports = format` hand over the whole module, which `require` and a default import take.
    const value = ts.isExportAssignment(statement) ? statement.expression : moduleExports(statement);
    if (value) return value === declaration || ts.isIdentifier(value) && value.text === name;
    return ts.isExportDeclaration(statement) && !statement.moduleSpecifier && !!statement.exportClause
      && ts.isNamedExports(statement.exportClause)
      && statement.exportClause.elements.some(e => e.name.text === "default" && (e.propertyName ?? e.name).text === name);
  });
}

// A file that hands on a default it imports: `export { default } from "./Card"` or `module.exports = require("./Card")`.
const passesDefault = /\bexport\s*\{[^}]*\bdefault\b[^}]*\}\s*from\b|\bmodule\.exports\s*=\s*require\s*\(/;

// What an import of the file names in its path: `Card` for components/Card.tsx, `button` for button/index.ts.
// An index.ts at the root has none.
function moduleName(file: string) {
  const base = posix.basename(file).replace(/\.[^.]+$/, "");
  return base !== "index" ? base : posix.dirname(file) === "." ? "" : posix.basename(posix.dirname(file));
}
