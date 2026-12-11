/**
 * Disallows a read of a whole body, such as `response.text()`, where a body
 * must stream: in a plugin and in a host. A buffered body costs memory for its
 * full size, and the first byte waits for the last.
 *
 * @example
 * // ❌ Incorrect
 * const html = await response.text();
 *
 * // ✅ Correct
 * return new Response(response.body.pipeThrough(transform), response);
 */

const READS = new Set(["text", "arrayBuffer", "bytes", "json", "blob", "formData"]);

const noBufferedBody = {
	meta: {},
	create(context) {
		return {
			CallExpression(node) {
				const { callee } = node;
				if (
					node.arguments.length === 0 &&
					callee.type === "MemberExpression" &&
					!callee.computed &&
					READS.has(callee.property.name)
				) {
					context.report({
						message: `\`${callee.property.name}()\` reads the whole body into memory. Pipe the body through a stream.`,
						node,
					});
				}
			},
		};
	},
};

const rules = { "no-buffered-body": noBufferedBody };

export default rules;
