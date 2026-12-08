import { readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ESTree } from "vite";
import { parseSync, Visitor } from "vite";
import { packageName } from "./standalone.js";

/**
 * The export conditions of each runtime that the server runs on, besides
 * `import`, `require`, and `default`, as each runtime enables them with no
 * flags. Why each: Bun and Deno take their own entry of a package before its
 * `node` entry.
 */
const RUNTIME_CONDITIONS = [
	["node", "node-addons", "module-sync"],
	["bun", "node", "node-addons"],
	["deno", "node", "module-sync"],
] as const;

/**
 * The extensions that `require()` tries after a path, and an index file. Why
 * TypeScript: Bun also tries it, in another order, so the trace keeps each
 * file that a path can name.
 */
const EXTENSIONS = [".js", ".json", ".node", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts"];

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

/** Whether `node` is in one of the source ranges `spans`. */
function within(node: ESTree.Node, spans: readonly [number, number][]): boolean {
	return spans.some(([start, end]) => node.start >= start && node.end <= end);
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

/** `node` without the parentheses around it, as in `(__require())("x")`. */
function unwrap(node: ESTree.Node): ESTree.Node {
	return node.type === "ParenthesizedExpression" ? unwrap(node.expression) : node;
}

/** Whether `node` is `import.meta.<name>`. */
function isImportMeta(node: ESTree.Node | undefined, name: string): boolean {
	return (
		node?.type === "MemberExpression" &&
		node.object.type === "MetaProperty" &&
		memberName(node) === name
	);
}

/** The members of `import.meta` that load no file. */
const SAFE_META = new Set(["main", "env", "hot"]);

/** The members of `require` that load no file. Why: `require.call(this, name)` and similar load a module. */
const SAFE_REQUIRE = new Set(["resolve", "main", "cache", "extensions"]);

/** The members of `module` in CommonJS that name its location. */
const MODULE_LOCATION = new Set(["path", "paths", "filename"]);

/** A name that a bundler gives a `require` function, such as `__require` or `__require2`. */
const REQUIRE_NAME = /^_*require\d*$/u;

/** The functions of `node:module` and `node:url` that the trace follows, by local name. */
const KNOWN_IMPORTS = new Set(["createRequire", "register", "fileURLToPath"]);

/**
 * Whether the module `file` runs as CommonJS, as Node decides. Why the other
 * way when unsure: CommonJS adds the opaque rules for `__dirname` and `require`.
 */
function isCommonJs(
	file: string,
	{ type, hasModuleSyntax }: { type: unknown; hasModuleSyntax: boolean },
): boolean {
	if (/\.m[jt]s$/u.test(file) || hasModuleSyntax) {
		return false;
	}
	return !(/\.[jt]sx?$/u.test(file) && type === "module");
}

/** The name of the function that `callee` calls, through the local names in `aliases`. */
function calleeName(callee: ESTree.Node, aliases: ReadonlyMap<string, string>): string | undefined {
	const node = unwrap(callee);
	const name = node.type === "Identifier" ? node.name : memberName(node);
	return name == null ? undefined : (aliases.get(name) ?? name);
}

/** Whether `node` is a `createRequire()` call, or an arrow function that returns one and runs at once. */
function isCreate(node: ESTree.Node, aliases: ReadonlyMap<string, string>): boolean {
	const call = unwrap(node);
	if (call.type !== "CallExpression") {
		return false;
	}
	const callee = unwrap(call.callee);
	return callee.type === "ArrowFunctionExpression" && callee.body.type !== "BlockStatement"
		? isCreate(callee.body, aliases)
		: calleeName(callee, aliases) === "createRequire";
}

/**
 * The local names in `program` that hold a `require` function from
 * `createRequire()`, the names of functions that return one, the names that
 * hold `import.meta.url`, and the local names of {@link KNOWN_IMPORTS}.
 */
function bindingsOf(program: ESTree.Program, code: string) {
	const aliases = new Map<string, string>();
	const requires = new Set<string>();
	const getters = new Set<string>();
	const urls = new Set<string>();
	/** The source ranges that bind the result of a `createRequire()` to one of the names. */
	const ranges: [number, number][] = [];
	/** The source ranges of the functions that return a `require` function. */
	const bodies: [number, number][] = [];
	const exports = new Set<ESTree.Node>();
	const bind = (name: string, value: ESTree.Node) => {
		if (isCreate(value, aliases)) {
			requires.add(name);
			ranges.push([value.start, value.end]);
		} else if (isImportMeta(value, "url")) {
			urls.add(name);
		}
	};
	new Visitor({
		ExportSpecifier: ({ local }) => {
			// Why: a bundler exports its `require` function, and the chunk that imports it names it `__require`.
			if (local.type === "Identifier") {
				exports.add(local);
			}
		},
		ImportSpecifier: ({ imported, local }) => {
			const name = imported.type === "Identifier" ? imported.name : imported.value;
			if (KNOWN_IMPORTS.has(name)) {
				aliases.set(local.name, name);
			}
		},
		VariableDeclarator: ({ id, init }) => {
			if (id.type === "Identifier" && init != null) {
				bind(id.name, init);
			}
		},
		AssignmentExpression: ({ left, right }) => {
			if (left.type === "Identifier") {
				bind(left.name, right);
			}
		},
		FunctionDeclaration: (node) => {
			// Why the text: such a function binds the result inside, and returns or stores it.
			if (node.id != null && code.slice(node.start, node.end).includes("createRequire")) {
				getters.add(node.id.name);
				bodies.push([node.start, node.end]);
			}
		},
	}).visit(program);
	return { aliases, requires, getters, urls, ranges, bodies, exports };
}

/**
 * What the module `file` loads, or `undefined` when it does not parse.
 * `type` is the `type` of its package.
 *
 * A use of `import.meta`, of `createRequire()`, of a `require` function, or
 * in CommonJS of `__dirname`, `__filename`, or `module.path`, that the trace
 * does not follow makes the module opaque. Why: each one can name a file
 * that the trace cannot find.
 */
function referencesOf(file: string, type: unknown): References | undefined {
	const code = readFileSync(file, "utf8");
	const { program, module, errors } = parseSync(file, code);
	if (errors.length > 0) {
		return undefined;
	}
	const commonJs = isCommonJs(file, { type, hasModuleSyntax: module.hasModuleSyntax });
	const { aliases, requires, getters, urls, ranges, bodies, exports } = bindingsOf(program, code);
	const found: References = { specifiers: [], assets: [], opaque: false };
	/** The nodes that the trace follows, so the checks for opaque uses skip them. */
	const handled = new Set<ESTree.Node>(exports);
	const nameOf = (callee: ESTree.Node) => calleeName(callee, aliases);
	/** The calls to `createRequire()` whose result the module calls at once. */
	const consumed = new Set<ESTree.Node>();
	/** Whether `callee` is a `require` function, and marks the nodes that name it. */
	const isRequire = (node: ESTree.Node): boolean => {
		const callee = unwrap(node);
		if (callee.type === "Identifier") {
			handled.add(callee);
			return (
				callee.name === "require" || requires.has(callee.name) || REQUIRE_NAME.test(callee.name)
			);
		}
		if (callee.type === "CallExpression") {
			const inner = unwrap(callee.callee);
			if (nameOf(inner) === "createRequire") {
				consumed.add(callee);
				return true;
			}
			handled.add(inner);
			return (
				inner.type === "Identifier" && (getters.has(inner.name) || REQUIRE_NAME.test(inner.name))
			);
		}
		const require =
			callee.type === "MemberExpression" &&
			memberName(callee) === "require" &&
			((callee.object.type === "Identifier" && callee.object.name === "module") ||
				callee.object.type === "MetaProperty");
		if (require) {
			handled.add(callee);
		}
		return require;
	};
	const add = (kind: Reference["kind"], node: ESTree.Node | null | undefined) => {
		const specifier = stringOf(node ?? undefined);
		// Why opaque: the module loads a computed path, so the tracer cannot find the file.
		found.opaque ||= specifier == null;
		const path = specifier?.startsWith("file:") === true ? pathOf(specifier) : specifier;
		found.opaque ||= specifier != null && path == null;
		if (path != null && !isBuiltin(path) && !SCHEME.test(path)) {
			found.specifiers.push({ kind, specifier: path });
		}
	};
	const addSource = (node: { source: ESTree.Node | null }, kind: string | undefined) => {
		if (node.source != null && kind !== "type") {
			add("import", node.source);
		}
	};
	/** Whether `node` is `import.meta.url`, or a name that holds it, and marks it. */
	const metaUrl = (node: ESTree.Node | undefined) => {
		const url =
			node != null &&
			(isImportMeta(node, "url") || (node.type === "Identifier" && urls.has(node.name)));
		if (url) {
			handled.add(node);
		}
		return url;
	};
	const creates: ESTree.CallExpression[] = [];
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
		TSImportEqualsDeclaration: ({ moduleReference }) => {
			if (moduleReference.type === "TSExternalModuleReference") {
				add("require", moduleReference.expression);
			}
		},
		CallExpression: (node) => {
			const {
				callee,
				arguments: [first, second],
			} = node;
			const name = nameOf(unwrap(callee));
			// Why the argument: a call with none, such as `__require()`, returns the function and loads nothing.
			if (isRequire(callee)) {
				if (first != null) {
					add("require", first);
				}
			} else if (name === "createRequire") {
				creates.push(node);
				// Why opaque for another base: the trace resolves from the module itself.
				found.opaque ||= !metaUrl(first);
			} else if (name === "fileURLToPath") {
				// Why: the path of the module itself leads to files that the trace cannot name.
				found.opaque ||= first?.type === "Identifier" && urls.has(first.name);
			} else if (name === "register" && metaUrl(second)) {
				// Why: `register()` of `node:module` loads a hook module relative to its second argument.
				add("import", first);
			} else if (name === "resolve" && callee.type === "MemberExpression") {
				const object = unwrap(callee.object);
				if (
					object.type === "MetaProperty" ||
					(object.type === "Identifier" && object.name === "require")
				) {
					handled.add(callee);
					add("resolve", first);
				}
			}
		},
		NewExpression: ({ callee, arguments: [first, second] }) => {
			if (callee.type === "Identifier" && callee.name === "URL" && metaUrl(second)) {
				const url = stringOf(first);
				found.opaque ||= url == null;
				found.assets.push(...(url == null ? [] : [url]));
			}
		},
		UnaryExpression: (node) => {
			if (node.operator === "typeof") {
				handled.add(node.argument);
			}
		},
		Property: (node) => {
			if (!node.computed) {
				handled.add(node.key);
			}
		},
		MemberExpression: (node) => {
			if (!node.computed) {
				handled.add(node.property);
			}
			const name = memberName(node);
			if (node.object.type === "MetaProperty") {
				handled.add(node.object);
				found.opaque ||= !handled.has(node) && !SAFE_META.has(name ?? "");
			} else if (node.object.type === "Identifier") {
				if (node.object.name === "require" && SAFE_REQUIRE.has(name ?? "")) {
					handled.add(node.object);
				}
				found.opaque ||=
					commonJs && node.object.name === "module" && MODULE_LOCATION.has(name ?? "");
			}
		},
		MetaProperty: (node) => {
			found.opaque ||= node.meta.name === "import" && !handled.has(node);
		},
		// Why: Bun compiles JSX to an import of a runtime that the source does not name.
		JSXElement: () => {
			found.opaque = true;
		},
		JSXFragment: () => {
			found.opaque = true;
		},
		VariableDeclarator: ({ id, init }) => {
			handled.add(id);
			// Why: the trace follows the name that holds `import.meta.url`, as a base of `new URL()`.
			if (init != null && isImportMeta(init, "url")) {
				handled.add(init);
			}
		},
		AssignmentExpression: ({ left }) => {
			handled.add(left);
		},
		FunctionDeclaration: ({ id }) => {
			if (id != null) {
				handled.add(id);
			}
		},
		Identifier: (node) => {
			const { name } = node;
			found.opaque ||= commonJs && (name === "__dirname" || name === "__filename");
			// Why: a `require` function that the module passes on loads a file that the trace cannot see.
			found.opaque ||=
				!handled.has(node) &&
				!within(node, bodies) &&
				((commonJs && name === "require") || requires.has(name));
		},
	}).visit(program);
	// Why: a `createRequire()` whose result has no name that the trace follows loads files it cannot see.
	found.opaque ||= creates.some((call) => !consumed.has(call) && !within(call, ranges));
	return found;
}

/** The path of a `file:` URL, or `undefined` when this host cannot read it, such as a URL with a host. */
function pathOf(url: string | URL): string | undefined {
	try {
		return fileURLToPath(url);
	} catch {
		return undefined;
	}
}

function isFile(path: string): boolean {
	return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** The parsed `package.json` of each directory that a trace read, or `undefined` when it has none. */
const manifests = new Map<string, Record<string, unknown> | undefined>();

function manifestOf(directory: string): Record<string, unknown> | undefined {
	if (!manifests.has(directory)) {
		const path = join(directory, "package.json");
		// Why the BOM: Node reads a `package.json` that starts with one.
		const manifest: unknown = isFile(path)
			? JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""))
			: undefined;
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
 * The files that `path` can name: the path or the path with an extension,
 * and the `main` of the directory or its index. Why both: Node, Bun, and a
 * path with a trailing `/` pick different ones. Why `main` once: Node does
 * not follow the `main` of the directory that a `main` names.
 */
function filesOf(path: string): string[] {
	const main = manifestOf(path)?.main;
	const entry =
		typeof main === "string"
			? [...filesWith(join(path, main)), ...indexesOf(join(path, main))]
			: [];
	return [...new Set([...filesWith(path), ...(entry.length > 0 ? entry : indexesOf(path))])];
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
		return conditional(map[key], undefined, conditions);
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

/**
 * The path that `target` gives for `conditions`. `star` replaces each `*` of
 * a target of a pattern key. Why the first valid entry of a list: Node skips a
 * target that is not a relative path or a package name.
 */
function conditional(
	target: unknown,
	star: string | undefined,
	conditions: readonly string[],
): string | undefined {
	if (typeof target === "string") {
		return star == null ? target : target.replaceAll("*", () => star);
	}
	if (Array.isArray(target)) {
		return target
			.map((each: unknown) => conditional(each, star, conditions))
			.find(
				(path) =>
					path != null &&
					(path.startsWith("./") ||
						!(SCHEME.test(path) || path.startsWith(".") || path.startsWith("/"))),
			);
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
	if (own?.name === name && own.exports != null && scope != null) {
		return { files: packageFile(scope, subpath, conditions), directory: scope };
	}
	let nearest: string | undefined;
	for (let each = dirname(from); each !== dirname(each); each = dirname(each)) {
		const candidate = join(each, "node_modules", name);
		if (!each.endsWith(`${sep}node_modules`) && manifestOf(candidate) != null) {
			const files = packageFile(candidate, subpath, conditions);
			nearest ??= candidate;
			// Why go on: for a package with no `exports`, `require()` looks in each `node_modules` above.
			if (files.length > 0 || manifestOf(candidate)?.exports != null) {
				return { files, directory: candidate };
			}
		}
	}
	return { files: [], directory: nearest };
}

/** The file that `specifier` names from the module `from`, for `conditions`. */
function resolveSpecifier(specifier: string, from: string, conditions: readonly string[]): Found {
	if (specifier.startsWith(".") || specifier.startsWith("/")) {
		// Why a URL for an import: an ECMAScript module resolves a specifier as a URL, with its query and escapes.
		const path = conditions.includes("import")
			? pathOf(new URL(specifier, pathToFileURL(from)))
			: resolvePath(dirname(from), specifier);
		return { files: path == null ? [] : filesOf(path), directory: scopeOf(from) };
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
	const parsed = new Set(entries);
	/**
	 * Adds `file`, and parses it when it can run: a module that an import
	 * loads, such as an extensionless file, or a module or an extensionless
	 * file that a URL names, such as a worker.
	 */
	const add = (file: string, { module }: { module: boolean }) => {
		if (!file.startsWith(base + sep)) {
			return;
		}
		files.add(file);
		// Why opaque: a WebAssembly module that an import loads can import other modules.
		if (module && file.endsWith(".wasm")) {
			opaque.add(file);
		}
		const runs = module ? !NOT_PARSED.test(file) : MODULE.test(file) || extname(file) === "";
		if (runs && !parsed.has(file)) {
			parsed.add(file);
			queue.push(file);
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
			const path = url?.protocol === "file:" ? pathOf(url) : undefined;
			if (path != null && isFile(path)) {
				add(path, { module: false });
			} else if (url?.protocol === "file:") {
				// Why: a URL of a directory, such as `new URL(".", import.meta.url)`, reads files that it does not name.
				opaque.add(path ?? module);
			}
		}
	}
	return { files, opaque };
}
