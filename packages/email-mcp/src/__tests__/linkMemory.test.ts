/**
 * What link resolution remembers between calls. Reading the same message again
 * must not GET every link in it again, and must still render the same markdown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeUrlProxy, htmlToMarkdown } from "../htmlToMarkdown.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const MINUTE = 60_000;
const link = (url: string) => `<p><a href="${url}">story</a></p>`;
const fetched = () => mockFetch.mock.calls.map(([url]) => url as string);

function timeout(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

/** A tracker that sends /r/<id> to a story page answering with `status`. */
function redirecting(status = 200) {
  return async (url: string) => ({
    url: url.replace("click.example.com/r", "news.example.com"),
    status,
  });
}

const TRACKED = link("https://click.example.com/r/1");
const RESOLVED = "[story](https://news.example.com/1)";

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(redirecting());
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await disposeUrlProxy();
});

describe("remembered links", () => {
  it("does not fetch a link again on the next conversion", async () => {
    const first = await htmlToMarkdown(TRACKED);
    const second = await htmlToMarkdown(TRACKED);

    expect(first).toBe(RESOLVED);
    expect(second).toBe(first);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("fetches only the links it has not seen", async () => {
    await htmlToMarkdown(TRACKED);
    const result = await htmlToMarkdown(TRACKED + link("https://click.example.com/r/2"));

    expect(fetched()).toEqual(["https://click.example.com/r/1", "https://click.example.com/r/2"]);
    expect(result).toBe(`${RESOLVED}\n\n[story](https://news.example.com/2)`);
  });

  it("looks a link up again after an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await htmlToMarkdown(TRACKED);
    vi.setSystemTime(Date.now() + 59 * MINUTE);
    await htmlToMarkdown(TRACKED);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Measured from the lookup, not from the last read.
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await htmlToMarkdown(TRACKED);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([429, 503])("does not remember where a %i answer left the link", async (status) => {
    mockFetch.mockImplementation(async (url: string) => ({ url, status }));
    expect(await htmlToMarkdown(TRACKED)).toBe("[story](https://click.example.com/r/1)");

    mockFetch.mockImplementation(redirecting());
    expect(await htmlToMarkdown(TRACKED)).toBe(RESOLVED);
  });

  it("does not remember a failed lookup", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await htmlToMarkdown(TRACKED)).toBe("[story](https://click.example.com/r/1)");
    expect(await htmlToMarkdown(TRACKED)).toBe(RESOLVED);
  });

  it("does not let a remembered link rewrite the start of a longer one", async () => {
    const home = link("https://click.example.com/");
    const tracked = link("https://click.example.com/r/1");
    mockFetch.mockImplementation(async (url: string) => ({
      url: url.endsWith("/1") ? "https://news.example.com/1" : "https://www.example.com/",
      status: 200,
    }));

    expect(await htmlToMarkdown(home)).toBe("[story](https://www.example.com/)");
    expect(await htmlToMarkdown(home + tracked)).toBe(
      `[story](https://www.example.com/)\n\n${RESOLVED}`,
    );
  });

  it("leaves a longer link alone when only the shorter one resolves", async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/1")) throw new TypeError("fetch failed");
      return { url: "https://www.example.com/", status: 200 };
    });
    const html = link("https://click.example.com/") + TRACKED;
    expect(await htmlToMarkdown(html)).toBe(
      "[story](https://www.example.com/)\n\n[story](https://click.example.com/r/1)",
    );
  });

  it("forgets the oldest links first once there are too many", async () => {
    const page = (n: number) =>
      Array.from({ length: 500 }, (_, i) => link(`https://click.example.com/r/${n}-${i}`)).join("");
    for (let n = 0; n < 5; n++) await htmlToMarkdown(page(n));
    mockFetch.mockClear();

    await htmlToMarkdown(page(4));
    expect(mockFetch).not.toHaveBeenCalled();
    await htmlToMarkdown(page(0));
    expect(mockFetch).toHaveBeenCalledTimes(500);
  });

  it("does not hold on to a huge link", async () => {
    const huge = link(`https://click.example.com/r/${"x".repeat(5000)}`);
    await htmlToMarkdown(huge);
    await htmlToMarkdown(huge);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe("links that never answer", () => {
  it("skips a link for five minutes once every attempt timed out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mockFetch.mockRejectedValue(timeout());
    const unresolved = "[story](https://click.example.com/r/1)";

    expect(await htmlToMarkdown(TRACKED)).toBe(unresolved);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(await htmlToMarkdown(TRACKED)).toBe(unresolved);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    vi.setSystemTime(Date.now() + 5 * MINUTE + 1);
    mockFetch.mockImplementation(redirecting());
    expect(await htmlToMarkdown(TRACKED)).toBe(RESOLVED);
  });

  it("remembers the answer when a retry succeeds", async () => {
    mockFetch.mockRejectedValueOnce(timeout());
    expect(await htmlToMarkdown(TRACKED)).toBe(RESOLVED);
    expect(await htmlToMarkdown(TRACKED)).toBe(RESOLVED);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe("conversions running at the same time", () => {
  it("share one fetch per link", async () => {
    mockFetch.mockImplementation(async (url: string) => {
      await new Promise((r) => setTimeout(r, 10));
      return redirecting()(url);
    });
    const html = Array.from({ length: 25 }, (_, i) =>
      link(`https://click.example.com/r/${i}`),
    ).join("");

    const [a, b] = await Promise.all([htmlToMarkdown(html), htmlToMarkdown(html)]);

    expect(b).toBe(a);
    expect(mockFetch).toHaveBeenCalledTimes(25);
  });
});

describe("a link one call gives up on", () => {
  it("keeps the answer another call got meanwhile", async () => {
    // The first call has a second link that holds up its last round, so the
    // other call gets its answer before the first one gives up.
    const other = "https://slow.example.com/r/2";
    let tries = 0;
    let second: Promise<string> | undefined;
    mockFetch.mockImplementation(async (url: string) => {
      if (url === other) {
        await new Promise((r) => setTimeout(r, 20));
        throw timeout();
      }
      tries++;
      if (tries === 3) {
        setTimeout(() => {
          second = htmlToMarkdown(TRACKED);
        }, 5);
      }
      if (tries <= 3) throw timeout();
      return redirecting()(url);
    });

    await htmlToMarkdown(TRACKED + link(other));
    expect(await second).toBe(RESOLVED);
    expect(await htmlToMarkdown(TRACKED)).toBe(RESOLVED);
    expect(tries).toBe(4);
  });
});

describe("settings", () => {
  it("does not use remembered links when resolution is disabled", async () => {
    await htmlToMarkdown(TRACKED);
    vi.stubEnv("URL_RESOLVE_DISABLE", "1");
    expect(await htmlToMarkdown(TRACKED)).toBe("[story](https://click.example.com/r/1)");
  });

  it("starts afresh when the proxy setting changes", async () => {
    await htmlToMarkdown(TRACKED);
    vi.stubEnv("URL_RESOLVE_PROXY", "http://proxy.internal:3128");
    await htmlToMarkdown(TRACKED);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("counts remembered links in the debug summary", async () => {
    const lines: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    vi.stubEnv("DEBUG_URL_RESOLVE", "1");
    vi.stubEnv("URL_RESOLVE_LOG", "/nonexistent/dir/log");
    await htmlToMarkdown(TRACKED);
    await htmlToMarkdown(TRACKED);
    stderr.mockRestore();

    const summaries = lines.filter((line) => line.includes("Summary:"));
    expect(summaries[0]).toContain("Summary: 1/1 resolved");
    expect(summaries[0]).not.toContain("remembered");
    expect(summaries[1]).toContain("1 remembered");
  });
});
