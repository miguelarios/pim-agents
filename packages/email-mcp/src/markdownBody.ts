import { Marked } from "marked";

/**
 * GitHub-flavoured, with a single newline kept as a line break: that is how a
 * person writing an email means "Best,\nMiguel", and how most mail-composing
 * agents write Markdown. A private instance, so no other code's options leak in.
 */
const renderer = new Marked({ gfm: true, breaks: true, async: false });

/**
 * The two parts of a `multipart/alternative` email built from one Markdown
 * source. The plain-text part is the Markdown itself: it was designed to read
 * as text, and converting it back down would only lose the link targets.
 */
export function markdownBodies(source: string): { text: string; html: string } {
  return { text: source, html: renderer.parse(source) as string };
}
