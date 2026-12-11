// Runs each check that the changes since the base need, and fails when one fails.
//
// - `node scripts/check.ts` formats the code, then runs lint, typecheck, the tests, and the
//   checks that the changed files need: the runtime check and the browser check.
// - `node scripts/check.ts --changeset-only --base <ref>` checks only the changesets. CI runs it.
// - `--no-readme` skips the README check, for a change that alters no documented behavior.
//
// Why one command: a check that runs on its own beats a doc that lists when to run it.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseChangesetFile } from "@changesets/parse";
import packageJson from "../package.json" with { type: "json" };

const { values: options } = parseArgs({
	options: {
		base: { type: "string" },
		"changeset-only": { type: "boolean", default: false },
		"no-readme": { type: "boolean", default: false },
	},
});

/** The lines of the output of `git` with `args`. Why it throws: a failed diff is not an empty one. */
function gitLines(args: string[]): string[] {
	// Why `quotePath`: Git quotes a path with a non-ASCII name, so `src/` would not match it.
	const run = spawnSync("git", ["-c", "core.quotePath=false", ...args], { encoding: "utf8" });
	if (run.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed:\n${run.stderr}`);
	}
	return run.stdout.split("\n").filter((line) => line !== "");
}

// Why no fallback to `HEAD`: it would skip each commit of the branch and pass.
const base = options.base ?? gitLines(["merge-base", "HEAD", "origin/main"])[0] ?? "HEAD";
const untracked = gitLines(["ls-files", "--others", "--exclude-standard"]);
// Why `--no-renames`: a rename lists only its new path, so a move out of `src/` would hide.
const changed = [...gitLines(["diff", "--name-only", "--no-renames", base]), ...untracked];
const added = new Set([
	...gitLines(["diff", "--name-only", "--no-renames", "--diff-filter=A", base]),
	...untracked,
]);

/** True when `path` is a file that `@changesets/read` reads as a changeset. */
function isChangeset(path: string): boolean {
	// Why these names: the reader skips `README.md` in any case, and the agent docs by exact name.
	return (
		/^\.changeset\/(?:pre\/)?[^./][^/]*\.md$/u.test(path) &&
		!/\/readme\.md$/iu.test(path) &&
		!/\/(?:AGENTS|CLAUDE|GEMINI)\.md$/u.test(path)
	);
}

/** Each problem with the changesets of the changes, such as a missing one. */
function changesetProblems(): string[] {
	const changesets = changed.filter((path) => isChangeset(path) && existsSync(path));
	const published = changed.filter((path) => path.startsWith("src/") && !path.endsWith(".test.ts"));
	const problems: string[] = [];
	// Why an empty changeset counts: `pnpm changeset --empty` marks a change with no release.
	if (published.length > 0 && !changesets.some((path) => added.has(path))) {
		problems.push(
			`${published.join(", ")} change the package, so add a changeset: \`pnpm changeset\`.`,
		);
	}
	// Why each changed changeset, and not only a new one: an edit can turn a `patch` into a `major`.
	return [...problems, ...changesets.flatMap((path) => bumpProblems(path))];
}

/** Each problem with the bump of the changeset at `path`. */
function bumpProblems(path: string): string[] {
	try {
		const { releases } = parseChangesetFile(readFileSync(path, "utf8"));
		return releases.flatMap((release) => {
			// Why: the release job fails on a package that is not in the workspace.
			if (release.name !== packageJson.name) {
				return [`${path} names \`${release.name}\`, not \`${packageJson.name}\`.`];
			}
			// Why: the package is 0.x, so a breaking change is a `minor`. A `major` would publish 1.0.
			return release.type === "major"
				? [`${path} is a \`major\`. In 0.x, a breaking change is a \`minor\`.`]
				: [];
		});
	} catch (error) {
		return [`${path} does not parse: ${String(error)}`];
	}
}

/**
 * A problem when the changes edit a JSDoc in `src/` and not the README. Why a JSDoc: a change to a
 * contract changes its JSDoc, and the README documents each contract for the app developer. Each
 * feature and fix in the history of this repo that edited a JSDoc also edited the README.
 */
function readmeProblem(): string | undefined {
	if (options["no-readme"] || changed.includes("README.md")) {
		return undefined;
	}
	const sources = changed.filter((path) => /^src\/.*(?<!\.test)\.ts$/u.test(path));
	if (sources.length === 0) {
		return undefined;
	}
	const diff = gitLines(["diff", base, "--", ...sources]).join("\n");
	const unseen = sources.filter((path) => added.has(path) && !diff.includes(`b/${path}`));
	// Why the opener too: a one-line JSDoc, such as `/** A log level. */`, has no `*` line.
	const jsdoc =
		/^[+-][ \t]*(?:\/\*\*|\*(?: |\/|$))/mu.test(diff) ||
		unseen.some((path) => /^\s*\/\*\*/mu.test(readFileSync(path, "utf8")));
	return jsdoc
		? `The changes to ${sources.join(", ")} edit a JSDoc, so update the README section that documents it. If the change alters no documented behavior, run with \`--no-readme\`.`
		: undefined;
}

/** Each pnpm script to run, in order, for the changed files. */
function scripts(): string[] {
	const all = ["fmt", "lint", "typecheck", "test"];
	// Why these paths: a listener, shutdown, a stream, the CLI, and the build act differently on
	// Node.js, Bun, and Deno, and only the built CLI shows it.
	const runtimes = changed.some((path) =>
		/^(?:src\/(?:node|cli|vercel|vite|react-router|tanstack-start)\/|src\/core\/(?:create-server|entry|shutdown|compression|event-stream|response-edge|plugins\/(?:streaming-compress|body-limit))|test\/(?:runtimes|harness|fixtures\/)|tsdown\.config|package\.json|mise\.)/u.test(
			path,
		),
	);
	// Why: each browser has its own stack format, and only a real browser shows it.
	const browsers = changed.some((path) =>
		/^(?:src\/client\/(?:client-errors|browser|index)|src\/core\/(?:client-error-report|plugins\/errors)|test\/(?:browsers|harness|fixtures\/client-errors\/))/u.test(
			path,
		),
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
	const problem = readmeProblem();
	if (problem != null) {
		process.stderr.write(`✗ README: ${problem}\n`);
		failed.push("README");
	}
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
