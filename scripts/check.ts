// Runs each check that the changes since the base need, and fails when one fails.
//
// - `node scripts/check.ts` formats the code, then runs lint, typecheck, and the tests of each
//   changed package, and the checks that the changed files need: app-server's runtime check and
//   browser check.
// - `node scripts/check.ts --changeset-only --base <ref>` checks only the changesets. CI runs it.
// - `--no-readme` skips the README check, for a change that alters no documented behavior.
//
// Why one command: a check that runs on its own beats a doc that lists when to run it.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseChangesetFile } from "@changesets/parse";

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

/** The name of each workspace package, by its directory under `packages/`. */
const packageNames = new Map(
	readdirSync("packages", { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(`packages/${entry.name}/package.json`))
		.map((entry) => {
			const { name } = JSON.parse(readFileSync(`packages/${entry.name}/package.json`, "utf8")) as {
				name: string;
			};
			return [entry.name, name] as const;
		}),
);

// Why no fallback to `HEAD`: it would skip each commit of the branch and pass.
const base = options.base ?? gitLines(["merge-base", "HEAD", "origin/main"])[0] ?? "HEAD";
const untracked = gitLines(["ls-files", "--others", "--exclude-standard"]);
// Why `--no-renames`: a rename lists only its new path, so a move out of `src/` would hide.
const changed = [...gitLines(["diff", "--name-only", "--no-renames", base]), ...untracked];
const added = new Set([
	...gitLines(["diff", "--name-only", "--no-renames", "--diff-filter=A", base]),
	...untracked,
]);

/** The changed files under `packages/<directory>/`, with that prefix removed. */
function changedIn(directory: string): string[] {
	const prefix = `packages/${directory}/`;
	return changed.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
}

/** True when `path` is a file that `@changesets/read` reads as a changeset. */
function isChangeset(path: string): boolean {
	// Why these names: the reader skips `README.md` in any case, and the agent docs by exact name.
	return (
		/^\.changeset\/(?:pre\/)?[^./][^/]*\.md$/u.test(path) &&
		!/\/readme\.md$/iu.test(path) &&
		!/\/(?:AGENTS|CLAUDE|GEMINI)\.md$/u.test(path)
	);
}

/** The package names that the changeset at `path` releases, or a problem when it does not parse. */
function releases(path: string): { names: string[]; problems: string[] } {
	try {
		const parsed = parseChangesetFile(readFileSync(path, "utf8")).releases;
		return {
			names: parsed.map((release) => release.name),
			problems: parsed.flatMap((release) => {
				// Why: the release job fails on a package that is not in the workspace.
				if (![...packageNames.values()].includes(release.name)) {
					return [`${path} names \`${release.name}\`, which is not a workspace package.`];
				}
				// Why: each package is 0.x, so a breaking change is a `minor`. A `major` would publish 1.0.
				return release.type === "major"
					? [`${path} is a \`major\`. In 0.x, a breaking change is a \`minor\`.`]
					: [];
			}),
		};
	} catch (error) {
		return { names: [], problems: [`${path} does not parse: ${String(error)}`] };
	}
}

/** Each problem with the changesets of the changes, such as a missing one. */
function changesetProblems(): string[] {
	const changesets = changed.filter((path) => isChangeset(path) && existsSync(path));
	const read = new Map(changesets.map((path) => [path, releases(path)]));
	const problems: string[] = [];
	for (const [directory, name] of packageNames) {
		const published = changedIn(directory).filter(
			(path) => path.startsWith("src/") && !path.endsWith(".test.ts"),
		);
		// Why an empty changeset counts: `pnpm changeset --empty` marks a change with no release.
		const covered = changesets.some((path) => {
			const names = read.get(path)?.names ?? [];
			return added.has(path) && (names.length === 0 || names.includes(name));
		});
		if (published.length > 0 && !covered) {
			problems.push(
				`${published.length} files in packages/${directory}/src change \`${name}\`, such as packages/${directory}/${published[0] ?? ""}, so add a changeset that names it: \`pnpm changeset\`.`,
			);
		}
	}
	// Why each changed changeset, and not only a new one: an edit can turn a `patch` into a `major`.
	return [...problems, ...[...read.values()].flatMap((result) => result.problems)];
}

/**
 * A problem when the changes edit a JSDoc in a package's `src/` and not its README. Why a JSDoc: a
 * change to a contract changes its JSDoc, and the README documents each contract for the app
 * developer. Each feature and fix in the history of app-server that edited a JSDoc also edited the
 * README.
 */
function readmeProblems(): string[] {
	if (options["no-readme"]) {
		return [];
	}
	return [...packageNames.keys()].flatMap((directory) => {
		const files = changedIn(directory);
		if (files.includes("README.md")) {
			return [];
		}
		const sources = files
			.filter((path) => /^src\/.*(?<!\.test)\.ts$/u.test(path))
			.map((path) => `packages/${directory}/${path}`);
		if (sources.length === 0) {
			return [];
		}
		const diff = gitLines(["diff", base, "--", ...sources]).join("\n");
		const unseen = sources.filter((path) => added.has(path) && !diff.includes(`b/${path}`));
		// Why the opener too: a one-line JSDoc, such as `/** A log level. */`, has no `*` line.
		const jsdoc =
			/^[+-][ \t]*(?:\/\*\*|\*(?: |\/|$))/mu.test(diff) ||
			unseen.some((path) => /^\s*\/\*\*/mu.test(readFileSync(path, "utf8")));
		return jsdoc
			? [
					`The changes to ${sources.join(", ")} edit a JSDoc, so update the section of packages/${directory}/README.md that documents it. If the change alters no documented behavior, run with \`--no-readme\`.`,
				]
			: [];
	});
}

/** Each command to run, in order, for the changed files. */
function commands(): string[][] {
	// Why each package on a root change: the toolchain, the lockfile, and CI reach each package.
	const root = changed.some((path) => !path.startsWith("packages/") && !isChangeset(path));
	const all: string[][] = [["pnpm", "run", "fmt"]];
	for (const [directory, name] of packageNames) {
		const files = changedIn(directory);
		if (!root && files.length === 0) {
			continue;
		}
		const scripts = ["lint", "typecheck", "test"];
		if (directory === "app-server") {
			// Why these paths: a listener, shutdown, a stream, the CLI, and the build act differently
			// on Node.js, Bun, and Deno, and only the built CLI shows it.
			const runtimes =
				changed.some((path) => /^(?:package\.json|mise\.)/u.test(path)) ||
				files.some((path) =>
					/^(?:src\/(?:node|cli|vercel|vite|react-router|tanstack-start)\/|src\/core\/(?:create-server|entry|shutdown|compression|event-stream|response-edge|plugins\/(?:streaming-compress|body-limit))|test\/(?:runtimes|harness|fixtures\/)|tsdown\.config|package\.json)/u.test(
						path,
					),
				);
			// Why: each browser has its own stack format, and only a real browser shows it.
			const browsers = files.some((path) =>
				/^(?:src\/client\/(?:client-errors|browser|index)|src\/core\/(?:client-error-report|plugins\/errors)|test\/(?:browsers|harness|fixtures\/client-errors\/))/u.test(
					path,
				),
			);
			if (runtimes || browsers) {
				scripts.push("build");
			}
			if (runtimes) {
				scripts.push("test:runtimes");
			}
			if (browsers) {
				scripts.push("test:browsers");
			}
		}
		all.push(...scripts.map((script) => ["pnpm", "--filter", name, "run", script]));
	}
	return all;
}

const failed: string[] = [];
for (const problem of changesetProblems()) {
	process.stderr.write(`✗ changeset: ${problem}\n`);
	failed.push("changeset");
}
if (!options["changeset-only"]) {
	for (const problem of readmeProblems()) {
		process.stderr.write(`✗ README: ${problem}\n`);
		failed.push("README");
	}
	for (const [command, ...args] of commands()) {
		const line = [command, ...args].join(" ");
		process.stdout.write(`\n▶ ${line}\n`);
		if (spawnSync(command ?? "", args, { stdio: "inherit" }).status !== 0) {
			failed.push(line);
		}
	}
}
if (failed.length > 0) {
	process.stderr.write(`\n✗ Failed: ${failed.join(", ")}\n`);
	process.exitCode = 1;
} else {
	process.stdout.write("\n✓ Each check passed.\n");
}
