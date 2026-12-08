import { readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ESTree } from "vite";
import { parseSync, Visitor } from "vite";
import { packageName } from "./standalone.js";

/**
 * The export conditions of each runtime that the server runs on, besides
 * `import`, `require`, and `default`. Why each: Bun and Deno take their own
 * entry of a package before its `node` entry, and Node takes a
 * `node-addons` and a `module-sync` entry.
 */
const RUNTIME_CONDITIONS = [
	["node", "node-addons", "module-sync"],
	["bun", "node"],
	["deno", "node"],
] as const;

/**
 * The extensions that `require()` tries after a path, and an index file. Why
 * TypeScript: Bun also tries it, in another order, so the trace keeps each
 * file that a path can name.
 */
const EXTENSIONS = [".js", ".json", ".node", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];

/** A file that a module loads, but that the tracer does not parse. */
const NOT_PARSED = /\.(?:json|node|wasm)$/u;

/** A file that the tracer parses. Why TypeScript: Bun can take a `.ts` entry of a package. */
const MODULE = /\.[cm]?[jt]sx?$/u;

/** A specifier that names no file, such as `node:fs`, `bun:sqlite`, or a `data:` URL. */
const SCHEME = /^[a-z][a-z\d+.-]*:/iu;

/** A specifier that a module loads, and how. `resolve` is `require.resolve()` or `import.meta.resolve()`. */
type Reference = { kind: "import" | "require" | "resolve"; specifier: string };

/** What a module loads. */
type References = {
	specifiers: Reference[];
	/** The URLs of `new URL(url, import.meta.url)`. */
	assets: string[];
	/** Whether the module reads a file whose path the tracer cannot find. */
	opaque: boolean;
};

/** The files that a specifier can name, and the directory of the package that holds them. */
type Found = { files: string[]; directory: string | undefined };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value != null && !Array.isArray(value);
}

/** The string of a literal or of a template with no expression, else `undefined`. */
function stringOf(node: ESTree.Node | undefined): string | undefined {
	if (node?.type === "Literal" && typeof node.value === "string") {
		return node.value;
	}
	if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
		return node.quasis[0]?.value.cooked ?? undefined;
	}
	return undefined;
}

/** The name of a member, such as `url` in `import.meta.url` or in `import.meta["url"]`. */
function memberName(node: ESTree.Node | undefined): string | undefined {
	if (node?.type !== "MemberExpression") {
		return undefined;
	}
	if (node.computed) {
		return stringOf(node.property);
	}
	return node.property.type === "Identifier" ? node.property.name : undefined;
}

/** Whether `node` is `import.meta.<name>`. */
function isImportMeta(node: ESTree.Node | undefined, name: string): boolean {
	return (
		node?.type === "MemberExpression" &&
		node.object.type === "MetaProperty" &&
		memberName(node) === name
	);
}

/** The name of a function that `callee` calls, such as `fileURLToPath` in `url.fileURLToPath()`. */
function nameOf(callee: ESTree.Node): string | undefined {
	return callee.type === "Identifier" ? callee.name : memberName(callee);
}

/** Whether `callee` is `require` or `module.require`. */
function isRequire(callee: ESTree.Node): boolean {
	return (
		(callee.type === "Identifier" && callee.name === "require") ||
		(callee.type === "MemberExpression" &&
			callee.object.type === "Identifier" &&
			callee.object.name === "module" &&
			memberName(callee) === "require")
	);
}

/** Whether `callee` is `require.resolve` or `import.meta.resolve`. */
function isResolve(callee: ESTree.Node): boolean {
	return (
		callee.type === "MemberExpression" &&
		memberName(callee) === "resolve" &&
		((callee.object.type === "Identifier" && callee.object.name === "require") ||
			callee.object.type === "MetaProperty")
	);
}

/**
 * What the module `file` loads, or `undefined` when it does not parse.
 * `type` is the `type` of its package.
 */
function referencesOf(file: string, type: unknown): References | undefined {
	const { program, module, errors } = parseSync(file, readFileSync(file, "utf8"));
	if (errors.length > 0) {
		return undefined;
	}
	// Why as Node decides: `__dirname` and `__filename` are not defined in an ECMAScript module, so code
	// that reads them there, such as the CommonJS branch of Emscripten output, never runs.
	const commonJs = /\.c[jt]s$/u.test(file)
		? true
		: !/\.m[jt]s$/u.test(file) && type !== "module" && !module.hasModuleSyntax;
	const found: References = { specifiers: [], assets: [], opaque: false };
	/** The calls to `createRequire()` whose result the module does not name `require`. */
	let requires = 0;
	const add = (kind: Reference["kind"], node: ESTree.Node | null | undefined) => {
		const specifier = stringOf(node ?? undefined);
		// Why opaque: the module loads a computed path, so the tracer cannot find the file.
		found.opaque ||= specifier == null || kind === "resolve";
		if (specifier != null && !isBuiltin(specifier) && !SCHEME.test(specifier)) {
			found.specifiers.push({ kind, specifier });
		}
	};
	const addSource = (node: { source: ESTree.Node | null }, kind: string | undefined) => {
		if (node.source != null && kind !== "type") {
			add("import", node.source);
		}
	};
	new Visitor({
		ImportDeclaration: (node) => {
			addSource(node, node.importKind);
		},
		ExportNamedDeclaration: (node) => {
			addSource(node, node.exportKind);
		},
		ExportAllDeclaration: (node) => {
			addSource(node, node.exportKind);
		},
		ImportExpression: (node) => {
			add("import", node.source);
		},
		CallExpression: ({ callee, arguments: [first, second] }) => {
			if (isRequire(callee)) {
				add("require", first);
			} else if (nameOf(callee) === "register" && isImportMeta(second, "url")) {
				// Why: `register()` of `node:module` loads a hook module relative to its second argument.
				add("import", first);
			} else if (isResolve(callee)) {
				add("resolve", first);
			} else if (nameOf(callee) === "fileURLToPath") {
				found.opaque ||= isImportMeta(first, "url");
			} else if (nameOf(callee) === "createRequire") {
				requires += 1;
			}
		},
		NewExpression: ({ callee, arguments: [first, second] }) => {
			if (callee.type === "Identifier" && callee.name === "URL" && isImportMeta(second, "url")) {
				const url = stringOf(first);
				found.opaque ||= url == null;
				found.assets.push(...(url == null ? [] : [url]));
			}
		},
		// Why: the trace follows a call to `require` only, so a `createRequire()` with another name is opaque.
		VariableDeclarator: ({ id, init }) => {
			if (
				id.type === "Identifier" &&
				id.name === "require" &&
				init?.type === "CallExpression" &&
				nameOf(init.callee) === "createRequire"
			) {
				requires -= 1;
			}
		},
		MemberExpression: (node) => {
			found.opaque ||= isImportMeta(node, "dirname") || isImportMeta(node, "filename");
		},
		Identifier: ({ name }) => {
			found.opaque ||= commonJs && (name === "__dirname" || name === "__filename");
		},
	}).visit(program);
	found.opaque ||= requires > 0;
	return found;
}

function isFile(path: string): boolean {
	return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** The parsed `package.json` of each directory that a trace read, or `undefined` when it has none. */
const manifests = new Map<string, Record<string, unknown> | undefined>();

function manifestOf(directory: string): Record<string, unknown> | undefined {
	if (!manifests.has(directory)) {
		const path = join(directory, "package.json");
		const manifest: unknown = isFile(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
		manifests.set(directory, isRecord(manifest) ? manifest : undefined);
	}
	return manifests.get(directory);
}

/** The directory of the nearest `package.json` above `file`: the package that holds it. */
function scopeOf(file: string): string | undefined {
	for (
		let directory = dirname(file);
		directory !== dirname(directory);
		directory = dirname(directory)
	) {
		if (manifestOf(directory) != null) {
			return directory;
		}
	}
	return undefined;
}

/** The file at `path`, else each file that `path` with an extension names. */
function filesWith(path: string): string[] {
	return isFile(path)
		? [path]
		: EXTENSIONS.map((extension) => path + extension).filter((each) => isFile(each));
}

/** Each index file of the directory `path`. */
function indexesOf(path: string): string[] {
	return EXTENSIONS.map((extension) => join(path, `index${extension}`)).filter((each) =>
		isFile(each),
	);
}

/**
 * The files that `path` can name, as `require()` finds them: the path or the
 * path with an extension, else the `main` of the directory, else its index.
 * Why `main` once: Node does not follow the `main` of the directory that a
 * `main` names.
 */
function filesOf(path: string): string[] {
	const files = filesWith(path);
	const main = files.length > 0 ? undefined : manifestOf(path)?.main;
	const entry =
		typeof main === "string"
			? [...filesWith(join(path, main)), ...indexesOf(join(path, main))]
			: [];
	if (files.length > 0 || entry.length > 0) {
		return files.length > 0 ? files : entry;
	}
	return indexesOf(path);
}

/**
 * The target of `key` in an `exports` or `imports` map: the exact key, else
 * the pattern with the longest prefix before its `*`. Then the first
 * condition of an object, in its own order, that is in `conditions`.
 */
function mapped(
	map: Record<string, unknown>,
	key: string,
	conditions: readonly string[],
): string | undefined {
	if (Object.hasOwn(map, key) && !key.includes("*")) {
		return conditional(map[key], "", conditions);
	}
	const [pattern] = Object.keys(map)
		.filter((each) => {
			const [prefix = "", suffix, more] = each.split("*");
			return (
				suffix != null &&
				more == null &&
				key.length >= each.length &&
				key.startsWith(prefix) &&
				key.endsWith(suffix)
			);
		})
		.toSorted((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);
	const [prefix = "", suffix = ""] = pattern?.split("*") ?? [];
	return pattern == null
		? undefined
		: conditional(map[pattern], key.slice(prefix.length, key.length - suffix.length), conditions);
}

function conditional(
	target: unknown,
	star: string,
	conditions: readonly string[],
): string | undefined {
	if (typeof target === "string") {
		return target.replaceAll("*", star);
	}
	if (Array.isArray(target)) {
		return target
			.map((each: unknown) => conditional(each, star, conditions))
			.find((path) => path != null);
	}
	return isRecord(target)
		? Object.entries(target)
				.filter(([condition]) => condition === "default" || conditions.includes(condition))
				.map(([, value]) => conditional(value, star, conditions))
				.find((path) => path != null)
		: undefined;
}

/** The file of `subpath`, such as `.` or `./server`, of the package in `directory`. */
function packageFile(directory: string, subpath: string, conditions: readonly string[]): string[] {
	const exports = manifestOf(directory)?.exports;
	if (exports == null) {
		return filesOf(join(directory, subpath));
	}
	const map =
		isRecord(exports) && Object.keys(exports).some((key) => key.startsWith("."))
			? exports
			: { ".": exports };
	const path = mapped(map, subpath, conditions);
	return path?.startsWith("./") === true && isFile(join(directory, path))
		? [join(directory, path)]
		: [];
}

/** The file of a bare specifier, from the package itself or the nearest `node_modules` that holds the package. */
function resolvePackage(specifier: string, from: string, conditions: readonly string[]): Found {
	const name = packageName(specifier);
	const subpath = `.${specifier.slice(name.length)}`;
	const scope = scopeOf(from);
	const own = scope == null ? undefined : manifestOf(scope);
	// Why: a package with `exports` can import itself by its own name.
	let directory = own?.name === name && own.exports != null ? scope : undefined;
	for (
		let each = dirname(from);
		directory == null && each !== dirname(each);
		each = dirname(each)
	) {
		const candidate = join(each, "node_modules", name);
		if (!each.endsWith(`${sep}node_modules`) && manifestOf(candidate) != null) {
			directory = candidate;
		}
	}
	return {
		files: directory == null ? [] : packageFile(directory, subpath, conditions),
		directory,
	};
}

/** The file that `specifier` names from the module `from`, for `conditions`. */
function resolveSpecifier(specifier: string, from: string, conditions: readonly string[]): Found {
	if (specifier.startsWith(".") || specifier.startsWith("/")) {
		return { files: filesOf(resolvePath(dirname(from), specifier)), directory: scopeOf(from) };
	}
	if (!specifier.startsWith("#")) {
		return resolvePackage(specifier, from, conditions);
	}
	const scope = scopeOf(from);
	const imports = scope == null ? undefined : manifestOf(scope)?.imports;
	const path = isRecord(imports) ? mapped(imports, specifier, conditions) : undefined;
	if (scope == null || path == null || !path.startsWith("./")) {
		return path == null || scope == null
			? { files: [], directory: scope }
			: resolvePackage(path, join(scope, "package.json"), conditions);
	}
	return { files: filesWith(join(scope, path)).slice(0, 1), directory: scope };
}

/** What a trace found. */
export type Trace = {
	/** Each file that the server can load. */
	files: Set<string>;
	/**
	 * Each file or package directory whose package the server reads in a way
	 * that the trace cannot follow, so the package must keep each file.
	 */
	opaque: Set<string>;
};

/**
 * The files under `base` that the modules `entries` can load on Node, Bun,
 * and Deno.
 *
 * The trace follows each `import`, `export … from`, `import()`, `require()`,
 * and `register()` of a string, through the `exports` and `imports` of each
 * package with the conditions of each runtime, and each file of a
 * `new URL(url, import.meta.url)`. A module is opaque when it does not
 * parse, loads a computed path, or reads `__dirname`, `__filename`,
 * `import.meta.dirname`, `import.meta.filename`, or
 * `fileURLToPath(import.meta.url)`. A module that gives a string to
 * `require.resolve()` or `import.meta.resolve()` is opaque, and so is the
 * package of the file that it resolves. A package that holds no file for a
 * specifier is opaque too.
 *
 * @example
 * trace(["/app/build/server/index.js"], "/app/build/server");
 */
export function trace(entries: readonly string[], base: string): Trace {
	manifests.clear();
	const files = new Set(entries);
	const opaque = new Set<string>();
	const queue = [...entries];
	/** Adds `file`, and parses it when it is a module, such as an extensionless file that `require()` loads. */
	const add = (file: string, { module }: { module: boolean }) => {
		if (file.startsWith(base + sep) && !files.has(file)) {
			files.add(file);
			if (module ? !NOT_PARSED.test(file) : MODULE.test(file)) {
				queue.push(file);
			}
		}
	};
	const follow = (module: string, { kind, specifier }: Reference) => {
		for (const runtime of RUNTIME_CONDITIONS) {
			const conditions = [kind === "import" ? "import" : "require", ...runtime];
			const { files: found, directory } = resolveSpecifier(specifier, module, conditions);
			for (const file of found) {
				add(file, { module: kind !== "resolve" });
			}
			// Why the package: it holds a file that the module reads at run time, or the trace cannot find the file.
			for (const path of kind === "resolve" || found.length === 0 ? [...found, directory] : []) {
				if (path != null) {
					opaque.add(path);
				}
			}
		}
	};
	for (const module of queue) {
		const scope = scopeOf(module);
		const references = referencesOf(module, scope == null ? undefined : manifestOf(scope)?.type);
		if (references?.opaque !== false) {
			opaque.add(module);
		}
		for (const reference of references?.specifiers ?? []) {
			follow(module, reference);
		}
		for (const asset of references?.assets ?? []) {
			const url = URL.parse(asset, pathToFileURL(module));
			const path = url?.protocol === "file:" ? fileURLToPath(url) : undefined;
			// Why opaque: a URL of a directory, such as `new URL(".", import.meta.url)`, reads files that it does not name.
			if (path != null && isFile(path)) {
				add(path, { module: false });
			} else if (path != null) {
				opaque.add(module);
			}
		}
	}
	return { files, opaque };
}
