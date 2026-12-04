import { describe, expect, it } from "vitest";
import { markdownBodies } from "../markdownBody.js";

describe("markdownBodies", () => {
  it("renders bullets, bold, italics and links as HTML", () => {
    const { html } = markdownBodies(
      "Hi team,\n\n- **Budget** is due Friday\n- See [the doc](https://example.com/doc)\n\n_Thanks_",
    );

    expect(html).toContain("<ul>");
    expect(html).toContain("<li><strong>Budget</strong> is due Friday</li>");
    expect(html).toContain('<a href="https://example.com/doc">the doc</a>');
    expect(html).toContain("<em>Thanks</em>");
  });

  it("renders numbered lists and headings", () => {
    const { html } = markdownBodies("## Agenda\n\n1. Intro\n2. Demo");

    expect(html).toContain("<h2>Agenda</h2>");
    expect(html).toContain("<ol>");
    expect(html).toContain("<li>Demo</li>");
  });

  it("keeps a single line break a line break, as a person writing an email means it", () => {
    const { html } = markdownBodies("Best,\nMiguel");

    expect(html).toContain("Best,<br>Miguel");
  });

  it("renders GitHub-style tables", () => {
    const { html } = markdownBodies("| Item | Cost |\n| --- | --- |\n| Hotel | $200 |");

    expect(html).toContain("<table>");
    expect(html).toContain("<td>Hotel</td>");
  });

  it("uses the Markdown itself as the plain-text part, since it already reads as text", () => {
    const source = "- one\n- **two**";

    expect(markdownBodies(source).text).toBe(source);
  });
});
