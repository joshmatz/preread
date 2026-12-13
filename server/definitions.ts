import { posix } from "node:path";
import ts from "typescript";
import type { Mode } from "../src/types.ts";
import { reviewSource, sourceHash } from "./review-source.ts";
import { usesOf } from "./references.ts";
import {
  assignedTo, assignedValue, commonJs, declarationAt, dotted, exportsProperty, identifierAt, installedAt, installedExport, isBareSpecifier,
  isModuleExports, isPackagePath, linkedModule, propertyOwner, readInstalledFile, requireBinding, requireSpec, requireValue, scripts,
  symbolAt, typedAt, type PackageInfo, type RepoFiles,
} from "./package-definitions.ts";

const notFound = (name: string) => new Error(`No definition found for “${name}”.`);
// `at` is where the declaration's name starts, when the walk through the repository found it.
type Location = { file: string; line: number; code: string; package?: PackageInfo; at?: number };
type Resolve = (from: string, spec: string) => string | undefined;
export type ReviewSource = Awaited<ReturnType<typeof reviewSource>>;
export type RepositoryNames = ReturnType<typeof repositoryNames>;

// Lines split on \n alone, as Git and the browser count them.
function position(code: string, line: number, column: number, name: string) {
  let start = 0;
  for (let n = 1; n < line && start !== -1; n++) start = code.indexOf("\n", start) + 1 || -1;
  const end = code.indexOf("\n", start);
  if (start === -1 || (end === -1 ? code.length : end) < start + column + name.length
    || code.slice(start + column, start + column + name.length) !== name)
    throw new Error("The call has moved. Refresh the review and try again.");
  return start + column;
}

// The module an expression such as `_.pick` or `knex(table).select` starts from.
function importedFrom(checker: ts.TypeChecker, token: ts.Identifier) {
  let head: ts.Expression = token;
  if (ts.isPropertyAccessExpression(token.parent) && token.parent.name === token) {
    head = token.parent.expression;
    while (ts.isPropertyAccessExpression(head) || ts.isElementAccessExpression(head) || ts.isCallExpression(head)
      || ts.isNonNullExpression(head) || ts.isParenthesizedExpression(head) || ts.isAsExpression(head)) head = head.expression;
  }
  if (!ts.isIdentifier(head)) return;
  const decl = checker.getSymbolAtLocation(head)?.declarations?.[0];
  const spec = !decl ? undefined
    : ts.isImportSpecifier(decl) ? decl.parent.parent.parent.moduleSpecifier
    : ts.isImportClause(decl) ? decl.parent.moduleSpecifier
    : ts.isNamespaceImport(decl) ? decl.parent.parent.moduleSpecifier
    : requireBinding(decl)?.spec;
  return spec && ts.isStringLiteral(spec) ? spec.text : undefined;
}

// What a CommonJS file assigns to the export `exported`: `exports.format = format`, `module.exports = { format }`,
// or, for its default, `module.exports = format`. A file that hands over another module, `module.exports =
// require("./other")`, gives that call for each name it doesn't assign itself.
function commonJsExport(ast: ts.SourceFile, exported: string) {
  let handedOver: ts.Expression | undefined;
  for (const statement of ast.statements) {
    const value = assignedValue(statement);
    if (!value) continue;
    const targets = assignedTo(value);
    if (targets.some(isModuleExports)) {
      if (exported === "default" || exported === "export=") return value;
      if (requireSpec(value)) handedOver ??= value;
      const property = ts.isObjectLiteralExpression(value) ? value.properties.find(p => p.name
        && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === exported) : undefined;
      if (property) return ts.isPropertyAssignment(property) ? property.initializer : property;
    } else if (targets.some(left => exportsProperty(left) === exported)) return value;
  }
  return handedOver;
}
// `module.exports = value`, where the value is the whole module rather than one of its exports: `module.exports =
// require("./other")` hands over each of the other module's exports, while `exports.tasks = require("./tasks")` exports
// that module as one name.
const wholeModule = (assigned: ts.Node) => assignedTo(assigned).some(isModuleExports);

// The repository as the review shows it, each file read and compiled once, and what a name declares,
// found by following imports the way the compiler would without types. Each file resolves imports with
// its nearest tsconfig.json or jsconfig.json, with the configs it extends inside the repository. The host never
// loads project plugins or global compiler libraries.
export function repositoryNames({ files, read: readFile, readMany, root }: ReviewSource) {
  const texts = new Map<string, Promise<string>>();
  const read = (file: string) => {
    let text = texts.get(file);
    if (!text) texts.set(file, text = readFile(file));
    return text;
  };
  // Files that won't load are left for `read`, which says why.
  const preload = async (wanted: string[]) => {
    const loaded = await readMany(wanted.filter(file => !texts.has(file)));
    for (const [file, text] of loaded) if (!texts.has(file)) texts.set(file, Promise.resolve(text));
  };
  const compiled = new Map<string, Promise<{ text: string; ast: ts.SourceFile; checker: ts.TypeChecker }>>();
  const compile = (p: string) => {
    let entry = compiled.get(p);
    if (!entry) compiled.set(p, entry = read(p).then(text => {
      const ast = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true);
      const compilerOptions = { allowJs: true, noLib: true, noResolve: true, types: [] };
      let checker: ts.TypeChecker | undefined;
      // Most files searched for a name are only read; the checker is built for those whose names get followed.
      return { text, ast, get checker() {
        return checker ??= ts.createProgram([p], compilerOptions, {
          ...ts.createCompilerHost(compilerOptions), getCurrentDirectory: () => "",
          fileExists: f => f === p, readFile: f => f === p ? text : undefined,
          getSourceFile: f => f === p ? ast : undefined, writeFile() {},
        }).getTypeChecker();
      } };
    }));
    return entry;
  };
  const resolvers = new Map<string, Promise<Resolve>>();
  const resolverFor = (file: string) => {
    let dir = posix.dirname(file);
    let config: string | undefined;
    while (!(config = ["tsconfig.json", "jsconfig.json"].map(n => posix.join(dir, n)).find(p => files.has(p))) && dir !== ".")
      dir = posix.dirname(dir);
    const key = config ?? "";
    let resolver = resolvers.get(key);
    if (!resolver) resolvers.set(key, resolver = (async () => {
      let settings: ts.CompilerOptions = { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Bundler };
      if (config) {
        // The parser reads extended configs synchronously, so they're read first. A package one, such as
        // @tsconfig/node20, is left out: those don't set paths.
        const configs = new Map<string, string>();
        const load = async (path: string): Promise<void> => {
          const text = configs.has(path) || configs.size >= 8 ? undefined : await read(path).catch(() => undefined);
          if (text === undefined) return;
          configs.set(path, text);
          for (const spec of [ts.parseConfigFileTextToJson(path, text).config?.extends ?? []].flat()) {
            const base = typeof spec === "string" && spec.startsWith(".") ? posix.join(posix.dirname(path), spec) : "";
            const extended = [base, base + ".json"].find(p => files.has(p));
            if (extended) await load(extended);
          }
        };
        await load(config);
        const json = ts.parseConfigFileTextToJson(config, configs.get(config) ?? "").config ?? {};
        const host = {
          useCaseSensitiveFileNames: true, readDirectory: () => [],
          fileExists: (p: string) => configs.has(p.slice(1)), readFile: (p: string) => configs.get(p.slice(1)),
        };
        settings = { ...settings, ...ts.parseJsonConfigFileContent(json, host, posix.join("/", dir), undefined, "/" + config).options };
      }
      const host = { fileExists: (p: string) => files.has(p.slice(1)), readFile: () => undefined };
      const resolved = new Map<string, string | undefined>();
      return (from: string, spec: string) => {
        const key = posix.dirname(from) + "\0" + spec;
        if (!resolved.has(key)) {
          let target = ts.resolveModuleName(spec, "/" + from, settings, host).resolvedModule?.resolvedFileName.slice(1);
          if (!target && isBareSpecifier(spec)) {
            const linked = linkedModule(root, from, spec);
            target = linked && files.has(linked) ? linked : undefined;
          }
          resolved.set(key, target);
        }
        return resolved.get(key);
      };
    })());
    return resolver;
  };

  const importTarget = async (from: string, spec?: ts.Expression) =>
    spec && ts.isStringLiteral(spec) ? (await resolverFor(from))(from, spec.text) : undefined;

  // The repository module a declaration takes whole: `import * as tasks`, `import tasks = require(…)` or
  // `const tasks = require(…)`, or a namespace that the imported module re-exports.
  async function boundModule(p: string, decl: ts.Node, depth = 0): Promise<string | undefined> {
    if (ts.isNamespaceImport(decl)) return importTarget(p, decl.parent.parent.moduleSpecifier);
    const required = requireBinding(decl);
    if (required?.exported === "export=") return importTarget(p, required.spec);
    const [spec, exported] = required ? [required.spec, required.exported]
      : ts.isImportSpecifier(decl) ? [decl.parent.parent.parent.moduleSpecifier, (decl.propertyName ?? decl.name).text]
      : ts.isImportClause(decl) ? [decl.parent.moduleSpecifier, "default"] : [];
    const target = await importTarget(p, spec);
    return target && exported !== undefined ? namespaceExport(target, exported, depth + 1) : undefined;
  }

  // The module the export `exported` of `p` stands for when it's a namespace: `export * as tasks from …`,
  // `import * as tasks from …` then `export { tasks }`, or CommonJS's `exports.tasks = require(…)`.
  async function namespaceExport(p: string, exported: string, depth: number): Promise<string | undefined> {
    if (depth > 8 || !scripts.test(p)) return;
    const text = await read(p);
    // Each way to export a namespace starts `export {`, `export *`, `export =` or `export default`, maybe with `type`, or
    // is CommonJS.
    if (!/\bexport\s*(?:type\b\s*)?(?:[*{=]|default\b)/.test(text) && !commonJs.test(text)) return;
    const { ast, checker } = await compile(p);
    const mod = checker.getSymbolAtLocation(ast);
    const decl = mod && checker.getExportsOfModule(mod).find(s => s.name === exported)?.declarations?.[0];
    if (decl && ts.isNamespaceExport(decl)) return importTarget(p, decl.parent.moduleSpecifier);
    if (decl && ts.isExportSpecifier(decl) && decl.parent.parent.moduleSpecifier) {
      const target = await importTarget(p, decl.parent.parent.moduleSpecifier);
      return target && namespaceExport(target, (decl.propertyName ?? decl.name).text, depth + 1);
    }
    const assigned = decl ? undefined : commonJsExport(ast, exported);
    const required = requireValue(assigned);
    if (required) {
      const target = await importTarget(p, required.spec);
      return target && (required.exported !== "export=" ? namespaceExport(target, required.exported, depth + 1)
        : wholeModule(assigned!) ? namespaceExport(target, exported, depth + 1) : target);
    }
    const local = decl && ts.isExportSpecifier(decl) ? checker.getExportSpecifierLocalTargetSymbol(decl)
      : decl && ts.isExportAssignment(decl) && ts.isIdentifier(decl.expression) ? checker.getSymbolAtLocation(decl.expression)
      : assigned && ts.isShorthandPropertyAssignment(assigned) ? checker.getShorthandAssignmentValueSymbol(assigned)
      : assigned && ts.isIdentifier(assigned) ? checker.getSymbolAtLocation(assigned) : undefined;
    const declaration = local?.declarations?.[0];
    if (declaration) return boundModule(p, declaration, depth);
    // A default import of a CommonJS file takes its `module.exports`, which holds the names it exports.
    if (!mod && exported === "default" && commonJs.test(text) && (!assigned || ts.isObjectLiteralExpression(assigned))) return p;
    if (decl || exported === "default") return;
    for (const statement of ast.statements) {
      if (!ts.isExportDeclaration(statement) || statement.exportClause) continue;
      const target = await importTarget(p, statement.moduleSpecifier);
      const found = target && await namespaceExport(target, exported, depth + 1);
      if (found) return found;
    }
  }

  // The repository module a dotted name is read from: `tasks` in `tasks.create()`, `lib.tasks` when `lib` re-exports
  // `tasks`, or `require("./tasks")`.
  async function moduleOf(p: string, node: ts.Node): Promise<string | undefined> {
    if (ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node)) {
      const [object, member] = ts.isQualifiedName(node) ? [node.left, node.right] : [node.expression, node.name];
      const outer = ts.isIdentifier(member) ? await moduleOf(p, object) : undefined;
      return outer && namespaceExport(outer, member.text, 1);
    }
    const required = requireSpec(node);
    if (required) return importTarget(p, required);
    if (!ts.isIdentifier(node)) return;
    const decl = (await compile(p)).checker.getSymbolAtLocation(node)?.declarations?.[0];
    return decl && boundModule(p, decl);
  }

  // What ⌘-click on `name` at `pos` in `file` finds by following imports alone.
  async function resolve(file: string, pos: number, name: string) {
    // Imports that leave the repository, tried in installed packages once the repository has no answer.
    const hops: { from: string; spec: string; exported: string }[] = [];
    let origin: string | undefined;
    let clicked: ts.Identifier | undefined;
    // A prop or key that declares itself, kept while the types may still name the property it fills.
    let declared: Location | undefined;
    const visited = new Set<string>();
    async function lookup(p: string, exported?: string): Promise<Location | undefined> {
      const key = JSON.stringify([p, exported]);
      if (visited.has(key) || visited.size >= 32 || !scripts.test(p)) return;
      visited.add(key);
      const { text, ast, checker } = await compile(p);
      const modulePath = await resolverFor(p);
      const follow = (spec: ts.Expression, id: string) => {
        if (!ts.isStringLiteral(spec)) return;
        const target = modulePath(p, spec.text);
        if (target) return lookup(target, id);
        // An installed package taken whole, as `module.exports = require("plain")` hands it on, stays where it's required.
        if (isBareSpecifier(spec.text) && id !== "export=") hops.push({ from: p, spec: spec.text, exported: id });
      };
      let symbol: ts.Symbol | undefined;
      if (exported !== undefined) {
        const mod = checker.getSymbolAtLocation(ast);
        symbol = mod && (checker.getExportsOfModule(mod).find(s => s.name === exported)
          ?? (exported === "default" || exported === "export=" ? mod.exports?.get(ts.InternalSymbolName.ExportEquals) : undefined));
        const assigned = symbol ? undefined : commonJsExport(ast, exported);
        const required = requireValue(assigned);
        if (required) {
          return follow(required.spec, required.exported !== "export=" ? required.exported : wholeModule(assigned!) ? exported : "export=");
        }
        if (assigned && ts.isShorthandPropertyAssignment(assigned)) symbol = checker.getShorthandAssignmentValueSymbol(assigned);
        else if (assigned && ts.isIdentifier(assigned)) symbol = checker.getSymbolAtLocation(assigned);
        // `module.exports = { format, pad }` holds names, as a namespace does, so a `require` of it stays where it is.
        else if (assigned && ts.isObjectLiteralExpression(assigned) && wholeModule(assigned)) return;
        else if (assigned) return { file: p, ...declarationAt(assigned, ast), code: text };
        if (!symbol) {
          if (exported === "default" || exported === "export=") return;
          const matches = new Map<string, Location>();
          for (const stmt of ast.statements) {
            if (!ts.isExportDeclaration(stmt) || stmt.exportClause || !stmt.moduleSpecifier) continue;
            const found = await follow(stmt.moduleSpecifier, exported);
            if (found) matches.set(JSON.stringify([found.file, found.line]), found);
          }
          return matches.size === 1 ? [...matches.values()][0] : undefined;
        }
      } else {
        const token = (clicked = identifierAt(ast, pos, name));
        if (!token) return;
        const spec = importedFrom(checker, token);
        if (spec && isBareSpecifier(spec) && !modulePath(p, spec)) origin = spec;
        const left = dotted(token);
        const ns = left && checker.getSymbolAtLocation(left)?.declarations?.[0];
        if (ns && ts.isNamespaceImport(ns)) return follow(ns.parent.parent.moduleSpecifier, name);
        const from = left && await moduleOf(p, left);
        if (from) return lookup(from, name);
        symbol = symbolAt(checker, token);
      }
      let decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (!decl) return;
      if (ts.isExportSpecifier(decl)) {
        const statement = decl.parent.parent;
        if (statement.moduleSpecifier) return follow(statement.moduleSpecifier, (decl.propertyName ?? decl.name).text);
        symbol = checker.getExportSpecifierLocalTargetSymbol(decl);
        decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      } else if (ts.isExportAssignment(decl) && ts.isIdentifier(decl.expression)) {
        symbol = checker.getSymbolAtLocation(decl.expression);
        decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      }
      if (!decl) return;
      if (ts.isImportSpecifier(decl)) return follow(decl.parent.parent.parent.moduleSpecifier, (decl.propertyName ?? decl.name).text);
      if (ts.isImportClause(decl)) return follow(decl.parent.moduleSpecifier, "default");
      const implementation = symbol?.declarations?.find(d => ts.isFunctionLike(d) && "body" in d && d.body);
      const target = implementation ?? decl;
      const found = { file: p, ...declarationAt(target, ast), code: text };
      // A name `require` binds leads where an import would, installed packages included; a module that can't be
      // followed leaves the line that requires it. So does a whole module that holds names, as `import * as` does, or an
      // installed one, and clicking that name lists its uses.
      const required = requireBinding(decl);
      if (required && (required.exported !== "export=" || ts.isStringLiteral(required.spec) && modulePath(p, required.spec.text))) {
        const tried = hops.length;
        return await follow(required.spec, required.exported) ?? (hops.length > tried ? undefined : found);
      }
      if (exported === undefined && clicked && ts.getNameOfDeclaration(target) === clicked && propertyOwner(clicked)) {
        declared = found;
        return;
      }
      return found;
    }
    const found = await lookup(file);
    return { found, declared, hops, origin, clicked };
  }

  // The given files and the repository files they import, two levels deep, as the review shows them.
  // Packages load only for the given files and their direct imports, which keeps SDKs imported
  // somewhere deeper from swamping the lookup.
  async function nearby(starts: string[], limit = 60): Promise<RepoFiles> {
    const texts = new Map<string, string>();
    for (const start of starts) texts.set(start, await read(start));
    const packagesFrom = new Set(starts);
    const imports = new Map<string, Resolve>();
    let frontier = [...starts];
    for (let depth = 0; depth < 2 && frontier.length; depth++) {
      if (depth === 1) for (const direct of frontier) packagesFrom.add(direct);
      for (const from of frontier) imports.set(from, await resolverFor(from));
      const targets = [...new Set(frontier.flatMap(from => ts.preProcessFile(texts.get(from)!, true, true).importedFiles
        .map(({ fileName }) => imports.get(from)!(from, fileName))))]
        .filter((target): target is string => !!target && !texts.has(target) && scripts.test(target))
        .slice(0, Math.max(0, limit - texts.size));
      frontier = [];
      for (let i = 0; i < targets.length; i += 8) {
        await Promise.all(targets.slice(i, i + 8).map(async target => {
          const text = await read(target).catch(() => undefined);
          if (text === undefined) return;
          texts.set(target, text);
          frontier.push(target);
        }));
      }
    }
    for (const file of texts.keys()) if (!imports.has(file)) imports.set(file, await resolverFor(file));
    return { texts, packagesFrom, resolve: (from, spec) => imports.get(from)?.(from, spec) };
  }

  return { read, preload, compile, resolve, nearby, importTarget, boundModule };
}

export async function functionDefinition(path: string, base: string, mode: Mode, side: string,
  file: string, line: number, column: number, name: string, version: string) {
  if (!["old", "new"].includes(side) || !scripts.test(file) || !Number.isSafeInteger(line)
    || !Number.isSafeInteger(column) || line < 1 || column < 0 || !name) throw notFound(name || "this call");
  const source = await reviewSource({ path, base, mode, side, version });
  const { files, changes, editorTarget, diff, root } = source;
  let result: Location;
  if (isPackagePath(file)) {
    const { code } = readInstalledFile(root, file);
    const found = installedAt(root, file, code, position(code, line, column, name), name).found;
    if (!found) throw notFound(name);
    result = found;
  } else {
    if (!files.has(file)) throw notFound(name);
    const names = repositoryNames(source);
    const pos = position(await names.read(file), line, column, name);
    result = await repositoryDefinition(names, pos);
    // Clicked where it's defined, a name lists the places that use it instead: the declaration itself, or a prop or
    // key whose type declares it on the same line. A use on that line, such as `x` in `(x) => x * 2`, isn't one.
    const token = identifierAt((await names.compile(file)).ast, pos, name);
    if (result.file === file && (result.at === pos || result.line === line && token && propertyOwner(token)))
      return usesOf(source, names, file, line, pos, name);
  }
  if (result.file === file && result.line === line) throw new Error(`“${name}” is defined on this line.`);
  const { at, ...location } = result;
  return {
    ...location, paths: [...files], changes,
    editorTarget: result.package ? sourceHash(result.code) : await editorTarget(result.file, result.code),
    diff: result.package ? undefined : await diff(result.file),
  };

  async function repositoryDefinition(names: RepositoryNames, pos: number): Promise<Location> {
    const code = await names.read(file);
    const { found, declared, hops, origin, clicked } = await names.resolve(file, pos, name);
    if (found) return found;
    let missing: string | undefined;
    for (const hop of hops) {
      const installed = installedExport(root, hop.from, hop.spec, hop.exported);
      if (installed.found) return installed.found;
      missing ??= installed.missing;
    }
    if (origin) {
      const installed = installedAt(root, file, code, pos, name, origin);
      if (installed.found) return installed.found;
      missing ??= installed.missing;
    }
    const [typed] = typedAt(root, [{ file, pos, name }], await names.nearby([file]));
    if (typed) return typed;
    if (declared && !ts.isJsxAttribute(clicked!.parent)) return declared;
    throw missing ? new Error(`“${name}” comes from ${missing}, which isn't installed in this worktree.`) : notFound(name);
  }
}
