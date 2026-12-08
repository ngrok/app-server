// Runs each check that the changes since the base need, and fails when one fails.
//
// - `node scripts/check.ts` formats the code, then runs lint, typecheck, the tests, and the
//   checks that the changed files need: the runtime check and the browser check.
// - `node scripts/check.ts --changeset-only --base <ref>` checks only the changesets. CI runs it.
//
// Why one command: a check that runs on its own beats a doc that lists when to run it.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
	options: { base: { type: "string" }, "changeset-only": { type: "boolean", default: false } },
});

/** The output of `git` with `args`, or `undefined` when it fails. */
function git(args: string[]): string | undefined {
	const run = spawnSync("git", args, { encoding: "utf8" });
	return run.status === 0 ? run.stdout.trim() : undefined;
}

const base = options.base ?? git(["merge-base", "HEAD", "origin/main"]) ?? "HEAD";
const changed = [
	...(git(["diff", "--name-only", base]) ?? "").split("\n"),
	...(git(["ls-files", "--others", "--exclude-standard"]) ?? "").split("\n"),
].filter((path) => path !== "");
const added = new Set(
	[
		...(git(["diff", "--name-only", "--diff-filter=A", base]) ?? "").split("\n"),
		...(git(["ls-files", "--others", "--exclude-standard"]) ?? "").split("\n"),
	].filter((path) => path !== ""),
);

/** Each problem with the changesets of the changes, such as a missing one. */
function changesetProblems(): string[] {
	const changesets = changed.filter(
		(path) => path.startsWith(".changeset/") && path.endsWith(".md") && added.has(path),
	);
	const published = changed.filter((path) => path.startsWith("src/") && !path.endsWith(".test.ts"));
	const problems: string[] = [];
	// Why an empty changeset counts: `pnpm changeset --empty` marks a change with no release.
	if (published.length > 0 && changesets.length === 0) {
		problems.push(
			`${published.join(", ")} change the package, so add a changeset: \`pnpm changeset\`.`,
		);
	}
	for (const path of changesets) {
		// Why: the package is 0.x, so a breaking change is a `minor`. A `major` would publish 1.0.
		if (/^"@ngrok\/app-server": major$/mu.test(readFileSync(path, "utf8"))) {
			problems.push(`${path} is a \`major\`. In 0.x, a breaking change is a \`minor\`.`);
		}
	}
	return problems;
}

/** Each pnpm script to run, in order, for the changed files. */
function scripts(): string[] {
	const all = ["fmt", "lint", "typecheck", "test"];
	// Why these paths: a listener, shutdown, a stream, the CLI, and the build act differently on
	// Node.js, Bun, and Deno, and only the built CLI shows it.
	const runtimes = changed.some((path) =>
		/^(?:src\/(?:node|cli|vercel|vite)\/|src\/core\/(?:shutdown|compression|event-stream|response-edge)|test\/(?:runtimes|harness|fixtures\/)|tsdown\.config|package\.json)/u.test(
			path,
		),
	);
	// Why: each browser has its own stack format, and only a real browser shows it.
	const browsers = changed.some((path) =>
		/^(?:src\/client\/client-errors|test\/browsers)/u.test(path),
	);
	if (runtimes || browsers) {
		all.push("build");
	}
	if (runtimes) {
		all.push("test:runtimes");
	}
	if (browsers) {
		all.push("test:browsers");
	}
	return all;
}

const failed: string[] = [];
for (const problem of changesetProblems()) {
	process.stderr.write(`✗ changeset: ${problem}\n`);
	failed.push("changeset");
}
if (!options["changeset-only"]) {
	for (const script of scripts()) {
		process.stdout.write(`\n▶ pnpm run ${script}\n`);
		if (spawnSync("pnpm", ["run", script], { stdio: "inherit" }).status !== 0) {
			failed.push(script);
		}
	}
}
if (failed.length > 0) {
	process.stderr.write(`\n✗ Failed: ${failed.join(", ")}\n`);
	process.exitCode = 1;
} else {
	process.stdout.write("\n✓ Each check passed.\n");
}
