import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import plugin from "./oxlint-plugin-app-server.js";

const pluginPath = join(import.meta.dirname, "oxlint-plugin-app-server.js");
const oxlintPath = join(import.meta.dirname, "..", "node_modules", ".bin", "oxlint");

/** `signal` is the test's abort signal: a timed-out test stops its oxlint process. */
type Fixture = { rule: string; source: string; fileName?: string; signal: AbortSignal };
type Run = { status: number; stdout: string; stderr: string };

/**
 * Writes one fixture and a config with one plugin rule on into a new directory, and runs oxlint there with `args`.
 * Each call has its own directory, so concurrent tests do not share files.
 */
async function runOxlint(
	{ rule, source, fileName = "a.ts", signal }: Fixture,
	args: string[],
): Promise<Run & { fixed: string }> {
	const directory = await mkdtemp(join(tmpdir(), "app-server-oxlint-plugin-"));
	try {
		await writeFile(
			join(directory, ".oxlintrc.json"),
			JSON.stringify({
				jsPlugins: [pluginPath],
				categories: {},
				rules: { [`app-server/${rule}`]: "error" },
			}),
		);
		await writeFile(join(directory, fileName), source);
		const run = await new Promise<Run>((resolve, reject) => {
			execFile(
				oxlintPath,
				[...args, fileName],
				{ cwd: directory, encoding: "utf8", signal },
				(error, stdout, stderr) => {
					if (error == null) {
						resolve({ status: 0, stdout, stderr });
						return;
					}
					// Why: oxlint exits with a number when it reports a diagnostic, which is not a failure here.
					if (typeof error.code !== "number") {
						reject(new Error("oxlint did not run", { cause: error }));
						return;
					}
					resolve({ status: error.code, stdout, stderr });
				},
			);
		});
		return { ...run, fixed: await readFile(join(directory, fileName), "utf8") };
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** Lints one fixture with one plugin rule on, and returns the rule IDs that oxlint reports. */
async function lint(fixture: Fixture): Promise<string[]> {
	const result = await runOxlint(fixture, ["--format=unix"]);
	const ruleIds = Array.from(
		result.stdout.matchAll(/\[Error\/app-server\((?<id>[a-z-]+)\)\]/gu),
		(match) => match.groups?.id ?? "",
	);
	// Why check the exit: a config error or a rule that throws also prints no rule diagnostic.
	if (ruleIds.length === 0 && result.status !== 0) {
		throw new Error(`oxlint exited with ${result.status}: ${result.stdout}${result.stderr}`);
	}
	return ruleIds;
}

/** Runs `oxlint --fix` on one fixture with one plugin rule on, and returns the fixed source. */
async function fix(fixture: Omit<Fixture, "fileName">): Promise<string> {
	return (await runOxlint(fixture, ["--fix"])).fixed;
}

describe.concurrent.each([
	{
		rule: "prefer-null-check",
		invalid: ["if (value === undefined) {}", "if (undefined !== value) {}"],
		valid: [
			"if (value == null) {}",
			"if (value != null) {}",
			'if (typeof Bun === "undefined") {}',
			"// oxlint-disable-next-line app-server/prefer-null-check -- `null` means a cleared value here.\nif (value === undefined) {}",
		],
	},
	{
		rule: "no-context-var",
		invalid: [
			"context.var.logger.info('loading');",
			"const { logger } = context.var;",
			"c.var.logger.info('loading');",
			"this.context.var.logger.info('loading');",
		],
		valid: [
			"context.get('logger').info('loading');",
			"const value = record['var'];",
			"const value = record.var;",
		],
	},
	{
		rule: "prefer-url-parse",
		invalid: [
			"function f(value: string) { if (!URL.canParse(value)) { return null; } return new URL(value).protocol; }",
			"const f = (raw: string) => (URL.canParse(raw) ? new URL(raw).href : raw);",
			"function f(url: string, base: string) { if (URL.canParse(url, base)) { return new URL(url, base); } }",
			"function f(request: Request) { return URL.canParse(request.url) ? new URL(request.url) : null; }",
		],
		valid: [
			"function f(value: string) { return URL.parse(value)?.protocol; }",
			"function f(path: string) { return URL.canParse(path); }",
			"function f(a: string, b: string) { return URL.canParse(a) ? new URL(b) : null; }",
			"function f(a: string) { return URL.canParse(a); }\nfunction g(a: string) { return new URL(a); }",
			"function f(value: string) { function parse(value: string) { return new URL(value); } return URL.canParse(value) ? parse(value) : null; }",
			"declare const value: string;\nURL.canParse(value);\nexport const g = (value: string) => new URL(value);",
			"function f(value: string, fallback: string) { if (!URL.canParse(value)) { value = fallback; } return new URL(value); }",
			"function f(next: () => string) { return URL.canParse(next()) ? new URL(next()) : null; }",
			"function f(URL: { canParse(value: string): boolean; new (value: string): object }, value: string) { return URL.canParse(value) ? new URL(value) : null; }",
		],
	},
	{
		rule: "descriptive-names",
		invalid: [
			"try { run(); } catch (e) { report(e); }",
			"const handle = (evt: Event) => evt;",
			"const { el } = refs;",
			"function first([e]: Error[]) { return e; }",
		],
		valid: [
			"try { run(); } catch (error) { report(error); }",
			"const value = { e: 1 };",
			"const { e: event } = events;",
		],
	},
	{
		rule: "no-boolean-positional-param",
		invalid: [
			"function flagRow(label: string, enabled: boolean) {}",
			"const toggle = (value: string, force?: boolean | undefined) => value;",
			"function flagRow(label: string, enabled: boolean = false) {}",
			"class Edge { close(status: number, aborted: boolean) {} }",
		],
		valid: [
			"function flagRow({ label, enabled }: { label: string; enabled: boolean }) {}",
			"function onOpenChange(id: string, open: boolean) {}",
			"function setEnabled(enabled: boolean) {}",
			"class Edge { close({ status, aborted }: { status: number; aborted: boolean }) {} }",
			"class Menu { onOpenChange(id: string, open: boolean) {} }",
		],
	},
	{
		rule: "prefer-function-declaration",
		invalid: [
			"export const double = (value: number) => value * 2;",
			"let double = function (value: number) { return value * 2; };",
		],
		valid: [
			"export function double(value: number) { return value * 2; }",
			"export const handler: Handler = (event) => event.id;",
			"function outer() { const inner = () => 1; return inner; }",
		],
	},
	{
		rule: "require-suppression-reason",
		invalid: [
			"// oxlint-disable-next-line no-console\nconsole.log(1);",
			"// eslint-disable-next-line no-console --\nconsole.log(1);",
		],
		valid: [
			"// oxlint-disable-next-line no-console -- the CLI prints its usage.\nconsole.log(1);",
			"// eslint-disable-next-line no-console -- the CLI prints its usage.\nconsole.log(1);",
		],
	},
	{
		rule: "no-sleep-in-tests",
		invalid: [
			"await new Promise((resolve) => setTimeout(resolve, 100));",
			"await new Promise((resolve) => { setTimeout(() => resolve(), 100); });",
		],
		valid: [
			"await new Promise((resolve) => { queueMicrotask(resolve); });",
			'await new Promise((resolve) => { source.once("ready", resolve); setTimeout(() => deferred.resolve(), 100); });',
			"await new Promise((resolve) => { setTimeout(({ resolve }) => resolve(), 100, deferred); });",
		],
	},
	{
		rule: "no-only-to-be-defined",
		invalid: [
			'it("loads", () => { expect(result).toBeDefined(); });',
			'it.each([1])("loads %s", () => { expect(result).toBeDefined(); });',
			'it.concurrent("loads", () => { expect(result).toBeDefined(); });',
			'it.each`value`("loads $value", () => { expect(result).toBeDefined(); });',
		],
		valid: [
			'it("loads", () => { expect(result).toBeDefined(); expect(result.id).toBe(1); });',
			'it("clears", () => { expect(result).not.toBeDefined(); });',
		],
	},
	{
		rule: "plain-words",
		invalid: [
			"// Ensures the stream flushes.\nflush();",
			"/** Leveraged by the host. */\nexport function f() {}",
			"// Flush first — the client waits.\nflush();",
			"// Ensuring the stream flushes.\nflush();",
			"// Utilizing the host.\nflush();",
		],
		valid: [
			"// Make sure the stream flushes.\nflush();",
			'const message = "ensure";',
			"// The insurance field.\nconst insurance = 1;",
			"/** Call `tools.ensure()` first. */\nexport function f() {}",
			"/**\n * @example\n * ```ts\n * await tools.ensure();\n * ```\n */\nexport function f() {}",
		],
	},
	{
		rule: "no-buffered-body",
		invalid: [
			"const html = await response.text();",
			"const bytes = await new Response(stream).arrayBuffer();",
			"const data = await context.req.json();",
		],
		valid: [
			"return context.text('ok');",
			"return context.json({ ok: true });",
			"const reader = response.body.getReader();",
		],
	},
	{
		rule: "no-config-teardown",
		invalid: [
			"afterEach(() => { vi.restoreAllMocks(); });",
			"beforeEach(() => vi.unstubAllEnvs());",
		],
		valid: ["afterEach(() => { server.close(); });"],
	},
])("$rule", ({ rule, invalid, valid }) => {
	it.for(invalid)("reports %s", async (source, { expect, signal }) => {
		await expect(lint({ rule, source, signal })).resolves.toStrictEqual([rule]);
	});

	it.for(valid)("allows %s", async (source, { expect, signal }) => {
		await expect(lint({ rule, source, signal })).resolves.toStrictEqual([]);
	});
});

describe.concurrent.each([
	{
		name: "a list with the marker",
		source: "const a = 1;\nconst b = 2;\nexport {\n\t//,\n\ta,\n\tb,\n};\n",
	},
	{
		name: "a list that holds a line comment",
		source: "const a = 1;\nconst b = 2;\nexport {\n\ta, // keep\n\tb,\n};\n",
	},
	{ name: "one specifier", source: "const a = 1;\nexport { a };\n" },
	{
		name: "a list wider than printWidth",
		source: `export { ${Array.from({ length: 8 }, (_, index) => `exportedNameNumber${index}`).join(", ")} } from "./names.js";\n`,
	},
])("multiline-exports allows $name", ({ source }) => {
	it("reports nothing", async ({ expect, signal }) => {
		await expect(lint({ rule: "multiline-exports", source, signal })).resolves.toStrictEqual([]);
	});
});

describe.concurrent("multiline-exports", () => {
	it("reports a list with a block comment, but does not fix it", async ({ expect, signal }) => {
		const source = "const a = 1;\nconst b = 2;\nexport { a, /* keep */ b };\n";

		await expect(lint({ rule: "multiline-exports", source, signal })).resolves.toStrictEqual([
			"multiline-exports",
		]);
		await expect(fix({ rule: "multiline-exports", source, signal })).resolves.toBe(source);
	});

	it("expands a short export list and adds the `//,` marker", async ({ expect, signal }) => {
		const source = "const a = 1;\nconst b = 2;\nexport { a, b };\n";

		await expect(fix({ rule: "multiline-exports", source, signal })).resolves.toBe(
			"const a = 1;\nconst b = 2;\nexport {\n\t//,\n\ta,\n\tb,\n};\n",
		);
	});
});

describe("the lint config", () => {
	const config = readFileSync(join(import.meta.dirname, "..", ".oxlintrc.json"), "utf8");

	it("turns on each rule of the plugin", ({ expect }) => {
		const off = Object.keys(plugin.rules).filter(
			(rule) => !new RegExp(`"app-server/${rule}": "error"`, "u").test(config),
		);

		expect(off).toStrictEqual([]);
	});

	it("gives a reason for each rule that it turns off", ({ expect }) => {
		let blockReason = false;
		const unexplained = config.split("\n").flatMap((line) => {
			// Why a block: one `// Why` comment can explain the rules under it, up to a blank line.
			if (line.trim() === "" || line.trim() === "{") {
				blockReason = false;
			} else if (/^\s*\/\/ Why/u.test(line)) {
				blockReason = true;
			}
			return /": "off"/u.test(line) && !line.includes("//") && !blockReason ? [line.trim()] : [];
		});

		expect(unexplained).toStrictEqual([]);
	});
});
