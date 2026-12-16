// Custom oxlint rules for the conventions that no built-in rule checks. Most come from the mantle
// and frontend repos, with fixes for the stricter rules here.

import descriptiveNames from "./oxlint-rules/descriptive-names.js";
import multilineExports from "./oxlint-rules/multiline-exports.js";
import noBooleanPositionalParam from "./oxlint-rules/no-boolean-positional-param.js";
import noBufferedBody from "./oxlint-rules/no-buffered-body.js";
import noContextVar from "./oxlint-rules/no-context-var.js";
import noSleepInTests from "./oxlint-rules/no-sleep-in-tests.js";
import plainWords from "./oxlint-rules/plain-words.js";
import preferFunctionDeclaration from "./oxlint-rules/prefer-function-declaration.js";
import preferNullCheck from "./oxlint-rules/prefer-null-check.js";
import preferUrlParse from "./oxlint-rules/prefer-url-parse.js";
import requireSuppressionReason from "./oxlint-rules/require-suppression-reason.js";
import testAssertions from "./oxlint-rules/test-assertions.js";

const plugin = {
	meta: { name: "app-server" },
	rules: {
		...descriptiveNames,
		...multilineExports,
		...noBooleanPositionalParam,
		...noBufferedBody,
		...noContextVar,
		...noSleepInTests,
		...plainWords,
		...preferFunctionDeclaration,
		...preferNullCheck,
		...preferUrlParse,
		...requireSuppressionReason,
		...testAssertions,
	},
};

export default plugin;
