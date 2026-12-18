/**
 * The content types of React Router's files that `mime` does not know, by
 * file extension. Why one constant: the server sends a file with this type,
 * and the build writes the compressed copies of a file by this type, so the
 * two must agree.
 */
export const CONTENT_TYPES: Readonly<Record<string, string>> = { ".data": "text/x-script" };

/**
 * The content types of the files of React Router RSC Framework Mode that
 * `mime` does not know: the Flight payload that its prerender pass writes
 * next to each page, such as `about.rsc`.
 */
export const RSC_CONTENT_TYPES: Readonly<Record<string, string>> = {
	".rsc": "text/x-component",
};
