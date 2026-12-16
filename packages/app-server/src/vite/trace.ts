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
 * The extensions that Bun and Deno try after a path, and an index file. Why
 * TypeScript: Bun also tries it, in another order, so the trace keeps each
 * file that a path can name. Why `.wasm`: Deno tries it for `require()`.
 */
const EXTENSIONS = [
	".js",
	".json",
	".node",
	".mjs",
	".cjs",
	".ts",
	".tsx",
	".jsx",
	".mts",
	".cts",
	".wasm",
];

/** The extensions that Node tries. Why apart: a file that only Bun loads does not stop the search of Node. */
const NODE_EXTENSIONS = [".js", ".json", ".node"];

/** The extensions that the runtime of `conditions` tries. */
function extensionsOf(conditions: readonly string[]): readonly string[] {
	return conditions.includes("bun") || conditions.includes("deno") ? EXTENSIONS : NODE_EXTENSIONS;
}

/** A file that a module loads, but that the tracer does not parse. */
const NOT_PARSED = /\.(?:json|node|wasm)$/u;

/** A file that the tracer parses. Why TypeScript: Bun can take a `.ts` entry of a package. */
const MODULE = /\.[cm]?[jt]sx?$/u;

/** A specifier that names no file, such as `node:fs`, `bun:sqlite`, or a `data:` URL. */
const SCHEME = /^[a-z][a-z\d+.-]*:/iu;

/** A package specifier of Deno, such as `npm:p@1/extra.cjs`. The groups are the name and the subpath. */
const NPM = /^npm:\/?(?<name>(?:@[^/]+\/)?[^/@]+)(?:@[^/]*)?(?<subpath>\/.*)?$/u;

/**
 * A specifier that a module loads, and how. `resolve-import` is
 * `import.meta.resolve()`, and `resolve-require` is `require.resolve()`.
 */
type Reference = {
	kind: "import" | "require" | "resolve-import" | "resolve-require";
	specifier: string;
};

/** What a module loads. */
type References = {
	specifiers: Reference[];
	/**
	 * The URLs of `new URL(url, import.meta.url)`, each with the URLs of the
	 * bases between, as in `new URL(url, new URL(base, import.meta.url))`.
	 */
	assets: string[][];
	/** The parts of each path that the module gives from the working directory. */
	cwd: string[][];
	/** Whether the module reads a file whose path the tracer cannot find. */
	opaque: boolean;
	/** Whether the module resolves from a directory that it names at run time, so each package can hold the file. */
	anywhere: boolean;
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

/** Whether `node` is `import.meta`. Why the name: `new.target` is a meta property too. */
function isMeta(node: ESTree.Node | undefined): boolean {
	return node?.type === "MetaProperty" && node.meta.name === "import";
}

/** Whether `node` is `import.meta.<name>`. */
function isImportMeta(node: ESTree.Node | undefined, name: string): boolean {
	return node?.type === "MemberExpression" && isMeta(node.object) && memberName(node) === name;
}

/** The members of `import.meta` that load no file. */
const SAFE_META = new Set(["main", "env", "hot"]);

/** The members of `require` that load no file. Why: `require.call(this, name)` and similar load a module. */
const SAFE_REQUIRE = new Set(["resolve", "main", "cache", "extensions"]);

/** The members of `module` in CommonJS that name its location. */
const MODULE_LOCATION = new Set(["path", "paths", "filename", "id"]);

/** A name that a bundler gives a `require` function, such as `__require` or `__require2`. */
const REQUIRE_NAME = /^_*require\d*$/u;

/** The functions of `node:module`, `node:url`, and `node:path` that the trace follows, by local name. */
const KNOWN_IMPORTS = new Set(["createRequire", "register", "fileURLToPath", "join", "resolve"]);

/**
 * Whether the module `file` runs as CommonJS, as Node decides. Why the other
 * way when unsure: CommonJS adds the opaque rules for `__dirname` and `require`.
 */
function isCommonJs(
	file: string,
	{ type, hasModuleSyntax }: { type: unknown; hasModuleSyntax: boolean },
): boolean {
	// Why the extension first: Bun erases an `import type` and runs a `.cts` file as CommonJS.
	if (/\.c[jt]s$/u.test(file)) {
		return true;
	}
	if (/\.m[jt]s$/u.test(file) || hasModuleSyntax) {
		return false;
	}
	return !(/\.[jt]sx?$/u.test(file) && type === "module");
}

/** Whether `program` has an import or an export that stays after TypeScript erases its types. */
function hasRuntimeModuleSyntax(program: ESTree.Program): boolean {
	return program.body.some((node) => {
		if (node.type === "ImportDeclaration") {
			const { specifiers } = node;
			const types =
				specifiers.length > 0 &&
				specifiers.every((each) => each.type === "ImportSpecifier" && each.importKind === "type");
			return node.importKind !== "type" && !types;
		}
		if (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
			return node.exportKind !== "type";
		}
		return node.type === "ExportDefaultDeclaration";
	});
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
 * The URLs from `import.meta.url` to the URL that `node` gives: none for
 * `import.meta.url`, one for `new URL(url, import.meta.url)`, and so on.
 * `undefined` when `node` is no such URL. `urls` holds the URLs of names.
 */
function chainOf(
	node: ESTree.Node | undefined,
	urls: ReadonlyMap<string, readonly string[]>,
): readonly string[] | undefined {
	if (node == null || isImportMeta(node, "url")) {
		return node == null ? undefined : [];
	}
	if (node.type === "Identifier") {
		return urls.get(node.name);
	}
	if (node.type !== "NewExpression" || node.callee.type !== "Identifier") {
		return undefined;
	}
	const [first, second] = node.arguments;
	const url = stringOf(first);
	const base = node.callee.name === "URL" ? chainOf(second, urls) : undefined;
	return url == null || base == null ? undefined : [...base, url];
}

/**
 * The local names in `program` that hold a `require` function from
 * `createRequire()`, the names of functions that return one, the URLs that
 * names hold, the names that hold different URLs, the names that an import
 * binds to a `require` function, and the local names of {@link KNOWN_IMPORTS}.
 */
function bindingsOf(program: ESTree.Program) {
	const aliases = new Map<string, string>();
	const requires = new Set<string>();
	const getters = new Set<string>();
	const urls = new Map<string, readonly string[]>();
	const ambiguous = new Set<string>();
	const shims = new Set<string>();
	/** The source ranges that bind the result of a `createRequire()` to one of the names. */
	const ranges: [number, number][] = [];
	/** The source ranges of the values that the getters return or store. */
	const returns: [number, number][] = [];
	const exports = new Set<ESTree.Node>();
	const declarations: ESTree.Function[] = [];
	const creates: ESTree.Node[] = [];
	const bind = (name: string, value: ESTree.Node) => {
		const chain = chainOf(value, urls);
		if (isCreate(value, aliases)) {
			requires.add(name);
			ranges.push([value.start, value.end]);
		} else if (chain != null && !ambiguous.has(name)) {
			const known = urls.get(name);
			// Why: the trace does not know which binding of the name a use reads.
			if (known != null && JSON.stringify(known) !== JSON.stringify(chain)) {
				urls.delete(name);
				ambiguous.add(name);
			} else {
				urls.set(name, chain);
			}
		}
	};
	new Visitor({
		ExportSpecifier: ({ local, exported }) => {
			// Why: a bundler exports its `require` function, and the chunk that imports it names it `__require`.
			for (const each of [local, exported]) {
				if (each.type === "Identifier") {
					exports.add(each);
				}
			}
		},
		ImportSpecifier: ({ imported, local }) => {
			const name = imported.type === "Identifier" ? imported.name : imported.value;
			if (KNOWN_IMPORTS.has(name)) {
				aliases.set(local.name, name);
			}
			if (REQUIRE_NAME.test(local.name)) {
				shims.add(local.name);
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
			declarations.push(node);
		},
		CallExpression: (node) => {
			if (isCreate(node, aliases)) {
				creates.push(node);
			}
		},
	}).visit(program);
	// Why the call: a minifier renames `createRequire`, as in `function t(){let n=e(import.meta.url);return t=()=>n,n}`.
	const functions: [number, number][] = [];
	for (const { id, start, end } of declarations) {
		if (id != null && creates.some((call) => call.start >= start && call.end <= end)) {
			getters.add(id.name);
			functions.push([start, end]);
		}
	}
	/** Exempts `node` when it is a name of a `require` function that a getter returns or stores. */
	const exempt = (node: ESTree.Node) => {
		const value = unwrap(node);
		if (value.type === "Identifier" && requires.has(value.name)) {
			returns.push([value.start, value.end]);
		}
	};
	new Visitor({
		// Why only a name: the function can also pass the `require` function on, and that use is opaque.
		ReturnStatement: ({ argument }) => {
			const value = argument == null ? undefined : unwrap(argument);
			if (value != null && within(value, functions)) {
				exempt(value.type === "SequenceExpression" ? (value.expressions.at(-1) ?? value) : value);
			}
		},
		// Why: the getter of Rolldown replaces itself, as in `__require = () => require`.
		AssignmentExpression: ({ left, right }) => {
			if (
				left.type === "Identifier" &&
				getters.has(left.name) &&
				right.type === "ArrowFunctionExpression" &&
				right.body.type !== "BlockStatement"
			) {
				exempt(right.body);
			}
		},
		// Why: `const load = getRequire()` holds the `require` function that the getter returns.
		VariableDeclarator: ({ id, init }) => {
			const call = init == null ? undefined : unwrap(init);
			if (
				id.type === "Identifier" &&
				call?.type === "CallExpression" &&
				call.arguments.length === 0 &&
				call.callee.type === "Identifier" &&
				getters.has(call.callee.name)
			) {
				requires.add(id.name);
			}
		},
	}).visit(program);
	return { aliases, requires, getters, urls, ambiguous, shims, ranges, returns, exports };
}

/** Whether `node` is `process.cwd()`. */
function isCwd(node: ESTree.Node | undefined): boolean {
	const call = node == null ? undefined : unwrap(node);
	return (
		call?.type === "CallExpression" &&
		call.callee.type === "MemberExpression" &&
		call.callee.object.type === "Identifier" &&
		call.callee.object.name === "process" &&
		memberName(call.callee) === "cwd"
	);
}

/**
 * The parts of the path that the call `node` of `name` joins to
 * `process.cwd()`, as in `join(process.cwd(), "node_modules/p/word.txt")`.
 * `undefined` when a part is computed, and none when the call names no such
 * path.
 */
function cwdPathOf(node: ESTree.CallExpression, name: string | undefined): string[][] | undefined {
	const [first, ...rest] = node.arguments;
	if ((name !== "join" && name !== "resolve") || !isCwd(first)) {
		return [];
	}
	const parts = rest.map((each) => stringOf(each));
	if (!parts.every((each) => each != null)) {
		return undefined;
	}
	// Why `.` first: `join()` keeps a path that starts with `/` under the working directory.
	return [name === "join" ? [join(".", ...parts)] : parts];
}

/** The URL that `chain` gives from the module `file`, as `chainOf` finds it. */
function urlOf(chain: readonly string[], file: string): URL | null {
	let url: URL | null = pathToFileURL(file);
	for (const each of chain) {
		url = url == null ? null : URL.parse(each, url);
	}
	return url;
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
	// Why after erasure: Bun runs a `.ts` file with only `import type` as CommonJS in a CommonJS package.
	const hasModuleSyntax = /\.[cm]?tsx?$/u.test(file)
		? hasRuntimeModuleSyntax(program)
		: module.hasModuleSyntax;
	const commonJs = isCommonJs(file, { type, hasModuleSyntax });
	const { aliases, requires, getters, urls, ambiguous, shims, ranges, returns, exports } =
		bindingsOf(program);
	const found: References = {
		specifiers: [],
		assets: [],
		cwd: [],
		opaque: false,
		anywhere: false,
	};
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
			// Why no argument: `require("./factory.cjs")(options)` calls what the module exports.
			return (
				callee.arguments.length === 0 &&
				inner.type === "Identifier" &&
				(getters.has(inner.name) || REQUIRE_NAME.test(inner.name))
			);
		}
		const require =
			callee.type === "MemberExpression" &&
			memberName(callee) === "require" &&
			((callee.object.type === "Identifier" && callee.object.name === "module") ||
				isMeta(callee.object));
		if (require) {
			handled.add(callee);
		}
		return require;
	};
	const add = (kind: Reference["kind"], node: ESTree.Node | null | undefined) => {
		const specifier = stringOf(node ?? undefined);
		// Why opaque: the module loads a computed path, so the tracer cannot find the file.
		found.opaque ||= specifier == null;
		const npm = specifier == null ? undefined : NPM.exec(specifier)?.groups;
		// Why: Deno loads an `npm:` specifier from the `node_modules` of the build, also for a name such as `buffer`.
		const path = npm == null ? specifier : `${npm.name}${npm.subpath ?? ""}`;
		const url = path?.startsWith("file:") === true;
		// Why opaque: this host cannot read the file of a URL with a host.
		found.opaque ||= url && path != null && pathOf(path) == null;
		if (path != null && (npm != null || (!isBuiltin(path) && (url || !SCHEME.test(path))))) {
			found.specifiers.push({ kind, specifier: path });
		}
	};
	const addSource = (node: { source: ESTree.Node | null }, kind: string | undefined) => {
		if (node.source != null && kind !== "type") {
			add("import", node.source);
		}
	};
	/** The URLs from `import.meta.url` to the URL that `node` gives, as {@link chainOf} finds them, and marks `node`. */
	const baseOf = (node: ESTree.Node | undefined) => {
		const chain = chainOf(node, urls);
		if (chain != null && node != null) {
			handled.add(node);
		}
		return chain;
	};
	/** Adds what a call of the `require` function `callee` loads. */
	const addRequire = (callee: ESTree.Node, first: ESTree.Node | undefined) => {
		// Why the argument: a call with none, such as `__require()`, returns the function and loads nothing.
		if (first != null) {
			add("require", first);
		}
		const shim = unwrap(callee);
		// Why opaque: an imported `require` function resolves a relative path from the module that made it.
		found.opaque ||=
			shim.type === "Identifier" &&
			shims.has(shim.name) &&
			stringOf(first)?.startsWith(".") === true;
	};
	/** Adds the hook module of a `register()` of `node:module`, which loads it relative to its second argument. */
	const addRegister = (first: ESTree.Node | undefined, second: ESTree.Node | undefined) => {
		const base = baseOf(second);
		if (base?.length === 0) {
			add("import", first);
		}
		// Why opaque: the trace resolves only from the module itself.
		found.opaque ||= base != null && base.length > 0;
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
			const cwd = cwdPathOf(node, name);
			found.cwd.push(...(cwd ?? []));
			// Why: a computed path from the working directory can name a file of each package.
			found.anywhere ||= cwd == null;
			if (isRequire(callee)) {
				addRequire(callee, first);
			} else if (name === "createRequire") {
				creates.push(node);
				// Why each package for another base: the function resolves from there, not from the module.
				found.anywhere ||= baseOf(first)?.length !== 0;
			} else if (name === "fileURLToPath") {
				// Why: the path of the module itself leads to files that the trace cannot name.
				found.opaque ||=
					first?.type === "Identifier" && (urls.has(first.name) || ambiguous.has(first.name));
			} else if (name === "register") {
				addRegister(first, second);
			} else if (name === "resolve" && callee.type === "MemberExpression") {
				const object = unwrap(callee.object);
				const meta = isMeta(object);
				if (meta || (object.type === "Identifier" && object.name === "require")) {
					handled.add(callee);
					add(meta ? "resolve-import" : "resolve-require", first);
					// Why: the second argument names the directories or the module to resolve from.
					found.anywhere ||= second != null;
				}
			}
		},
		NewExpression: ({ callee, arguments: [first, second] }) => {
			const base =
				callee.type === "Identifier" && callee.name === "URL" ? baseOf(second) : undefined;
			if (base != null) {
				const url = stringOf(first);
				found.opaque ||= url == null;
				found.assets.push(...(url == null ? [] : [[...base, url]]));
			}
			// Why: the name holds a URL that differs between its bindings.
			found.opaque ||= second?.type === "Identifier" && ambiguous.has(second.name);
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
			const name = memberName(node) ?? "";
			if (isMeta(node.object)) {
				handled.add(node.object);
				found.opaque ||= !handled.has(node) && !SAFE_META.has(name);
			} else if (node.object.type === "Identifier") {
				const object = node.object.name;
				if (object === "module") {
					handled.add(node.object);
				}
				// Why only a call: `const locate = require.resolve` passes the function on.
				if (
					object === "require" &&
					SAFE_REQUIRE.has(name) &&
					(name !== "resolve" || handled.has(node))
				) {
					handled.add(node.object);
				}
				// Why `require` unless a call: `module.require.bind(module)` passes the function on.
				found.opaque ||=
					commonJs &&
					object === "module" &&
					(MODULE_LOCATION.has(name) || (name === "require" && !handled.has(node)));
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
			// Why: `const { filename } = module` reads the location of the module.
			found.opaque ||=
				commonJs &&
				id.type === "ObjectPattern" &&
				init?.type === "Identifier" &&
				init.name === "module";
		},
		AssignmentExpression: ({ left, right }) => {
			handled.add(left);
			if (isImportMeta(right, "url")) {
				handled.add(right);
			}
		},
		FunctionDeclaration: ({ id }) => {
			if (id != null) {
				handled.add(id);
			}
		},
		Identifier: (node) => {
			const { name } = node;
			found.opaque ||= commonJs && (name === "__dirname" || name === "__filename");
			// Why: `const m = module` passes on `m.require` and the location of the module.
			found.opaque ||= commonJs && name === "module" && !handled.has(node);
			// Why: a `require` function that the module passes on loads a file that the trace cannot see.
			found.opaque ||=
				!handled.has(node) &&
				!within(node, returns) &&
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
		let manifest: unknown;
		try {
			// Why the BOM: Node reads a `package.json` that starts with one.
			manifest = isFile(path)
				? JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""))
				: undefined;
		} catch {
			// Why no error: the trace also reads the manifest of a directory that no runtime loads.
			manifest = undefined;
		}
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

/** The file at `path`, else each file that `path` with an extension of `conditions` names. */
function filesWith(path: string, conditions: readonly string[]): string[] {
	return isFile(path)
		? [path]
		: extensionsOf(conditions)
				.map((extension) => path + extension)
				.filter((each) => isFile(each));
}

/** Each index file of the directory `path`, for `conditions`. */
function indexesOf(path: string, conditions: readonly string[]): string[] {
	return extensionsOf(conditions)
		.map((extension) => join(path, `index${extension}`))
		.filter((each) => isFile(each));
}

/**
 * The files that `path` can name: the path or the path with an extension,
 * and the `main` of the directory or its index. Why both: Node, Bun, and a
 * path with a trailing `/` pick different ones. Why `main` once: Node does
 * not follow the `main` of the directory that a `main` names.
 */
function filesOf(path: string, conditions: readonly string[]): string[] {
	const main = manifestOf(path)?.main;
	const entry =
		typeof main === "string"
			? [...filesWith(join(path, main), conditions), ...indexesOf(join(path, main), conditions)]
			: [];
	return [
		...new Set([
			...filesWith(path, conditions),
			...(entry.length > 0 ? entry : indexesOf(path, conditions)),
		]),
	];
}

/** `segment` of a path with its escapes decoded, in lower case. */
function decodedSegment(segment: string): string {
	try {
		return decodeURIComponent(segment).toLowerCase();
	} catch {
		return segment;
	}
}

/**
 * Whether `target` is a path in its package that Node accepts: `./` and no
 * segment that is `.`, `..`, or `node_modules`, also when escaped.
 */
function isTarget(target: string): boolean {
	// Why decoded: Node rejects `%2e` as `.`, and only warns about an empty segment.
	return (
		target.startsWith("./") &&
		!target
			.slice(2)
			.split(/[\\/]/u)
			.some((segment) => [".", "..", "node_modules"].includes(decodedSegment(segment)))
	);
}

/**
 * The paths that `path` from the directory `directory` can name: as a URL,
 * with its escapes decoded and its query gone, and as text. Why both: Node
 * and Bun decode a target of `exports`, and Deno does not, and Bun reads a
 * relative import as text.
 */
function spellings(directory: string, path: string): string[] {
	const url = URL.parse(path, pathToFileURL(join(directory, sep)));
	const decoded = url?.protocol === "file:" ? pathOf(url) : undefined;
	return [
		...new Set([...(decoded == null ? [] : [resolvePath(decoded)]), resolvePath(directory, path)]),
	];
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
					(isTarget(path) || !(SCHEME.test(path) || path.startsWith(".") || path.startsWith("/"))),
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
		return filesOf(join(directory, subpath), conditions);
	}
	const map =
		isRecord(exports) && Object.keys(exports).some((key) => key.startsWith("."))
			? exports
			: { ".": exports };
	const target = mapped(map, subpath, conditions);
	return target != null && isTarget(target)
		? spellings(directory, target).filter((each) => isFile(each))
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
	if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("file:")) {
		// Why a URL for an import: an ECMAScript module resolves a specifier as a URL, with its query and escapes.
		const paths =
			conditions.includes("import") || specifier.startsWith("file:")
				? spellings(dirname(from), specifier)
				: [resolvePath(dirname(from), specifier)];
		return {
			files: [...new Set(paths.flatMap((path) => filesOf(path, conditions)))],
			directory: scopeOf(from),
		};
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
	return {
		files: spellings(scope, path).flatMap((each) => filesWith(each, conditions).slice(0, 1)),
		directory: scope,
	};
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
 * specifier is opaque too. The trace also keeps a literal path that a module
 * joins to `process.cwd()`, from `base`. When a module gives a second
 * argument to a resolve function, `base` is opaque.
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
	const add = (path: string, { module }: { module: boolean }) => {
		// Why: a URL such as `./lib//data.mjs` names the file that the directory walk finds as `lib/data.mjs`.
		const file = resolvePath(path);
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
		const resolve = kind.startsWith("resolve-");
		const mode = kind === "import" || kind === "resolve-import" ? "import" : "require";
		for (const runtime of RUNTIME_CONDITIONS) {
			const conditions = [mode, ...runtime];
			const { files: found, directory } = resolveSpecifier(specifier, module, conditions);
			for (const file of found) {
				add(file, { module: !resolve });
			}
			// Why: Bun resolves a bare specifier of a TypeScript module through the `paths` of its `tsconfig.json`.
			const scope = scopeOf(module);
			const aliased =
				directory == null && MODULE.test(module) && /\.[cm]?tsx?$/u.test(module) && scope != null
					? isFile(join(scope, "tsconfig.json"))
					: false;
			// Why the package: it holds a file that the module reads at run time, or the trace cannot find the file.
			for (const path of resolve || found.length === 0
				? [...found, aliased ? scope : directory]
				: []) {
				if (path != null) {
					opaque.add(path);
				}
			}
		}
	};
	/**
	 * Adds the file at `path`, else makes `path` opaque. Why: a directory, such
	 * as `new URL(".", import.meta.url)`, holds files that the module reads
	 * but does not name.
	 */
	const reach = (path: string) => {
		if (isFile(path)) {
			add(path, { module: false });
		} else {
			opaque.add(path);
		}
	};
	for (const module of queue) {
		const scope = scopeOf(module);
		const references = referencesOf(module, scope == null ? undefined : manifestOf(scope)?.type);
		if (references?.opaque !== false) {
			opaque.add(module);
		}
		// Why the whole base: the module can resolve the file in each package.
		if (references?.anywhere === true) {
			opaque.add(base);
		}
		for (const reference of references?.specifiers ?? []) {
			follow(module, reference);
		}
		for (const chain of references?.assets ?? []) {
			const url = urlOf(chain, module);
			if (url?.protocol === "file:") {
				// Why the directory of the module: this host cannot read the file of a URL with a host.
				reach(pathOf(url) ?? dirname(module));
			}
		}
		// Why the base: the server runs from its directory, as the trace finds its `node_modules`.
		for (const parts of references?.cwd ?? []) {
			reach(resolvePath(base, ...parts));
		}
	}
	return { files, opaque };
}
