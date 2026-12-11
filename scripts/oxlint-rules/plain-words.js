/**
 * Disallows the words that Simplified Technical English bans, and the em dash,
 * in a comment. `test/docs.test.ts` checks the repo markdown with the same list.
 *
 * @example
 * // ❌ Incorrect: a banned word from `BANNED_WORDS`, or an em dash aside.
 *
 * // ✅ Correct
 * // Why flush: the client waits for the shell of the page.
 */

/** Each banned word, with the word to write instead. */
export const BANNED_WORDS = {
	utilize: "use",
	facilitate: "help, or name the mechanism",
	orchestrate: "run, or name the mechanism",
	basically: "nothing",
	essentially: "nothing",
	comprehensive: "full, or name what it covers",
	robust: "name the failure it survives",
	ensure: "make sure, or name the mechanism",
	simply: "nothing",
	seamless: "nothing",
	leverage: "use",
};

/** A banned word in any inflection, such as its plural or past tense, and the em dash. */
export const PLAIN_WORDS = new RegExp(
	`\\b(?<word>${Object.keys(BANNED_WORDS)
		// Why: a word that ends in `e` drops it before `ing`.
		.map((word) => (word.endsWith("e") ? `${word.slice(0, -1)}(?=ing\\b)|${word}` : word))
		.join("|")})(?:s|d|ed|ing|ly)?\\b|(?<dash>—)`,
	"giu",
);

/** The banned word of `match`, in lowercase and with the `e` that its `ing` form drops. */
export function bannedWord(match) {
	const word = match.groups?.word?.toLowerCase();
	return word == null || word in BANNED_WORDS ? word : `${word}e`;
}

const plainWords = {
	meta: {},
	create(context) {
		return {
			Program() {
				for (const comment of context.sourceCode.getAllComments()) {
					// Why without code: a comment can name an API, such as `tools.ensure()`.
					const prose = comment.value.replaceAll(/```[\s\S]*?```|`[^`\n]*`/gu, "");
					for (const match of prose.matchAll(PLAIN_WORDS)) {
						const word = bannedWord(match);
						context.report({
							message:
								word == null
									? "Replace the em dash with a colon, a comma, parentheses, or a new sentence."
									: `Do not write "${match[0]}". Write: ${BANNED_WORDS[word]}.`,
							loc: comment.loc,
						});
					}
				}
			},
		};
	},
};

const rules = { "plain-words": plainWords };

export default rules;
