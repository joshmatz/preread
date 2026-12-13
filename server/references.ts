import { posix } from "node:path";
import ts from "typescript";
import type { Reference } from "../src/references.ts";
import type { RepositoryNames, ReviewSource } from "./definitions.ts";
import { identifierAt, lineOf, scripts, typedAt } from "./package-definitions.ts";

// A common name stops the search here, and the reader is told how far it got.
const SEARCH_FILES = 400;
const TYPED_FILES = 40;
type Mention = { file: string; pos: number; name: string };

// Where the name clicked at `clicked`, which `file` defines on `line`, is used: every name in this version of the
// worktree whose ⌘-click lands on that line. Git finds the files that mention it, and each mention is followed the
// way ⌘-click follows it. Imports and re-exports aren't uses, but one that renames the definition adds its new name
// to the search.
export async function usesOf(source: ReviewSource, names: RepositoryNames, file: string, line: number, clicked: number, name: string) {
  const { ast } = await names.compile(file);
  const declaration = identifierAt(ast, clicked, name)?.parent;
  if (!declaration) throw new Error(`No definition found for “${name}”.`);
  const defaultExport = exportsDefault(ast, declaration, name);
  const isMember = member(declaration);
  // A type parameter, or a name declared inside a function, can't be used from another file.
  const local = ts.isTypeParameterDeclaration(declaration) || !isMember && !!ts.findAncestor(declaration.parent, ts.isFunctionLike);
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
  // More files than a budget allows: the definition's own file first, then the files that also name its module,
  // since only those can import it. `tasks.create()` is among the few files that mention `tasks`, not the many that
  // say `create`.
  let near: Set<string> | undefined;
  const nearFirst = async (hits: string[]) => {
    near ??= new Set(module ? await source.search(module) : []);
    return hits.sort((a, b) => Number(b === file) - Number(a === file) || Number(near!.has(b)) - Number(near!.has(a)));
  };
  const mentioned = new Set<string>();
  const read = new Set<string>();
  const skipped = new Set<string>();
  const scanned = new Set<string>();
  for (let index = 0; index < words.length && index < 8; index++) {
    const hits = local ? [file] : (await source.search(words[index])).filter(hit => scripts.test(hit));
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
    const { ast } = compiled;
    const modules = wholeModules(ast);
    for (const token of identifiers(ast, word)) {
      const pos = token.getStart(ast);
      if (at === file && pos === clicked) continue;
      const parent = token.parent;
      // `import { format as show }` puts the uses under `show` in this file; `export { format as show }`, everywhere.
      if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === token) {
        if (!ts.isIdentifier(parent.name) || !await leadsHere(at, parent.name)) continue;
        if (ts.isImportSpecifier(parent)) await scan(at, parent.name.text);
        // Searching for `default` would read every file that exports one; the files that import it are found below.
        else if (parent.name.text !== "default" && !words.includes(parent.name.text)) words.push(parent.name.text);
        continue;
      }
      if (plumbing(token) || declares(token)) continue;
      // Without types, ⌘-click follows a name after a dot only out of `import * as` or a namespace, so
      // `prisma.task.create()` can't reach a function. Types reach members through any dot, and a function
      // through a module that `require` loads.
      const left = dotted(token);
      const throughModule = !!left && ts.isIdentifier(left) && modules.has(left.text);
      if (left && !isMember && !throughModule) continue;
      await settle({ file: at, pos, name: word }, isMember || throughModule);
    }
    // A default export can be imported under any name.
    if (!defaultExport || scanned.has(at + "\0")) return;
    scanned.add(at + "\0");
    for (const statement of ast.statements) {
      if (ts.isImportDeclaration(statement)) {
        const { name: local, namedBindings } = statement.importClause ?? {};
        // `import Tile from …` and `import { default as Tile } from …`.
        const locals = [local, ...namedBindings && ts.isNamedImports(namedBindings)
          ? namedBindings.elements.filter(element => element.propertyName?.text === "default").map(element => element.name) : []];
        for (const alias of locals) if (alias && !words.includes(alias.text) && await leadsHere(at, alias)) await scan(at, alias.text);
      }
      if (!ts.isExportDeclaration(statement) || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
      for (const element of statement.exportClause.elements) {
        if ((element.propertyName ?? element.name).text !== "default" || !ts.isIdentifier(element.name)) continue;
        // `export { default as Panel }` is imported as Panel; `export { default }` under this file's module name.
        const word = element.name.text === "default" ? moduleName(at) : element.name.text;
        if (word && !words.includes(word) && await leadsHere(at, element.name)) words.push(word);
      }
    }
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

const dotted = (token: ts.Identifier) => {
  const parent = token.parent;
  return ts.isPropertyAccessExpression(parent) && parent.name === token ? parent.expression
    : ts.isQualifiedName(parent) && parent.right === token ? parent.left : undefined;
};

// Names that stand for a whole module: `import * as tasks`, `import tasks = require(…)`, `const tasks = require(…)`,
// or a namespace the file declares.
function wholeModules(ast: ts.SourceFile) {
  const names = new Set<string>();
  for (const statement of ast.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (bindings && ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
    else if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name)) names.add(statement.name.text);
    else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) names.add(statement.name.text);
    else if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && initializer && ts.isCallExpression(initializer) && ts.isIdentifier(initializer.expression)
          && initializer.expression.text === "require") names.add(name.text);
      }
    }
  }
  return names;
}

// Imports and exports only pass a name along.
const plumbing = ({ parent }: ts.Identifier) => ts.isImportSpecifier(parent) || ts.isImportClause(parent)
  || ts.isNamespaceImport(parent) || ts.isImportEqualsDeclaration(parent) || ts.isExportSpecifier(parent) || ts.isExportAssignment(parent);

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
  return ast.statements.some(statement => ts.isExportAssignment(statement) && !statement.isExportEquals
      && ts.isIdentifier(statement.expression) && statement.expression.text === name
    || ts.isExportDeclaration(statement) && !statement.moduleSpecifier && !!statement.exportClause
      && ts.isNamedExports(statement.exportClause)
      && statement.exportClause.elements.some(e => e.name.text === "default" && (e.propertyName ?? e.name).text === name));
}

// What an import of the file names in its path: `Card` for components/Card.tsx, `button` for button/index.ts.
// An index.ts at the root has none.
function moduleName(file: string) {
  const base = posix.basename(file).replace(/\.[^.]+$/, "");
  return base !== "index" ? base : posix.dirname(file) === "." ? "" : posix.basename(posix.dirname(file));
}
