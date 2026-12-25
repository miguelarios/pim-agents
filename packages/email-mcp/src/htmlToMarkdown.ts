import { appendFileSync } from "node:fs";
import URLCleaner from "@backrunner/url-cleaner";
import sanitize from "sanitize-html";
import TurndownService from "turndown";
import { ProxyAgent } from "undici";

// Supplemental tracking params not covered by uBlock/AdGuard lists
const SUPPLEMENTAL_TRACKING_PARAMS = ["_ke", "sc_cid", "campaign_id"];

// Lazy-init singleton — constructed on first use, reused thereafter
let cleanerInstance: URLCleaner | null = null;

function getCleaner(): URLCleaner {
  if (!cleanerInstance) {
    cleanerInstance = new URLCleaner({ useDefaultLists: true });
  }
  return cleanerInstance;
}

/**
 * How link resolution reaches the network.
 *
 * `direct` is the default and the previous behaviour. `proxied` routes every
 * resolution fetch through URL_RESOLVE_PROXY. `broken` means a proxy was asked
 * for but cannot be built — resolution is then skipped entirely rather than
 * falling back to a direct fetch, because a direct fetch is the exact
 * disclosure the setting exists to prevent.
 */
type ProxyRoute =
  | { kind: "direct" }
  | { kind: "proxied"; dispatcher: ProxyAgent }
  | { kind: "broken"; reason: string };

/**
 * Keyed on the env value, so a changed setting rebuilds rather than sticking.
 * What was learned about links belongs to the route it was learned over.
 */
let routeCache: { key: string; route: ProxyRoute; links: LinkMemory } | undefined;

function proxyRoute(): { route: ProxyRoute; links: LinkMemory } {
  const key = process.env.URL_RESOLVE_PROXY?.trim() ?? "";
  if (routeCache?.key === key) return routeCache;

  // The old agent is no longer reachable; close it rather than leak its
  // sockets. Nothing awaits this — it is a teardown, not a step.
  if (routeCache?.route.kind === "proxied") {
    void routeCache.route.dispatcher.close().catch(() => {});
  }

  let route: ProxyRoute;
  if (key === "") {
    route = { kind: "direct" };
  } else {
    try {
      const url = new URL(key);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        route = { kind: "broken", reason: `unsupported proxy scheme "${url.protocol}"` };
      } else {
        route = { kind: "proxied", dispatcher: new ProxyAgent(key) };
      }
    } catch (err) {
      route = {
        kind: "broken",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  routeCache = { key, route, links: new LinkMemory() };
  return routeCache;
}

/** Closes the proxy agent, if one was built, and forgets resolved links. Part of shutdown. */
export async function disposeUrlProxy(): Promise<void> {
  if (routeCache?.route.kind === "proxied") {
    await routeCache.route.dispatcher.close().catch(() => {});
  }
  routeCache = undefined;
}

export async function disposeUrlCleaner(): Promise<void> {
  if (cleanerInstance) {
    await cleanerInstance.dispose();
    cleanerInstance = null;
  }
}

function stripSupplementalParams(urlStr: string): string {
  try {
    const url = new URL(urlStr);
    let removed = false;
    for (const key of SUPPLEMENTAL_TRACKING_PARAMS) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        removed = true;
      }
    }
    return removed ? url.toString() : urlStr;
  } catch {
    return urlStr;
  }
}

export async function cleanUrl(urlStr: string): Promise<string> {
  try {
    new URL(urlStr);
  } catch {
    return urlStr;
  }
  const cleaner = getCleaner();
  const result = await cleaner.cleanURLWithResult(urlStr);
  return stripSupplementalParams(result.url);
}

function isHiddenElement(style: string): boolean {
  const s = style.toLowerCase();
  if (!s.includes("display:none") && !s.includes("display: none")) {
    return false;
  }
  return (
    s.includes("height:0") ||
    s.includes("height: 0") ||
    s.includes("max-height:0") ||
    s.includes("max-height: 0") ||
    s.includes("overflow:hidden") ||
    s.includes("overflow: hidden") ||
    s.includes("opacity:0") ||
    s.includes("opacity: 0")
  );
}

/**
 * The one policy for inbound email HTML: what may survive from a message we
 * did not write.
 *
 * Used both when rendering to markdown and when quoting an original into an
 * outgoing reply. The second is why this is shared rather than inlined —
 * quoting unsanitised HTML would re-send a sender's script, style and tracking
 * pixels under our own From, to every recipient of the reply.
 */
const SANITIZE_OPTIONS: sanitize.IOptions = {
  allowedTags: [
    "p",
    "br",
    "b",
    "i",
    "em",
    "strong",
    "a",
    "ul",
    "ol",
    "li",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "table",
    "tr",
    "td",
    "th",
    "thead",
    "tbody",
    "blockquote",
    "pre",
    "code",
    "hr",
    "span",
    "div",
    "img",
  ],
  allowedAttributes: {
    a: ["href"],
    img: ["src", "alt", "width", "height", "style"],
  },
  exclusiveFilter: (frame) => {
    // Remove tracking pixels
    if (frame.tag === "img") {
      const w = Number.parseInt(frame.attribs.width || "", 10);
      const h = Number.parseInt(frame.attribs.height || "", 10);
      if ((w >= 0 && w <= 1) || (h >= 0 && h <= 1)) return true;
      const style = frame.attribs.style || "";
      if (isHiddenElement(style)) return true;
    }
    // Remove hidden elements
    const style = frame.attribs?.style || "";
    if (style && isHiddenElement(style)) return true;
    return false;
  },
};

/**
 * Strips inbound email HTML down to {@link SANITIZE_OPTIONS}: script and style
 * contents go entirely, the document wrapper and any unlisted tag go, tracking
 * pixels and hidden elements go.
 */
export function sanitizeEmailHtml(html: string): string {
  return sanitize(html, SANITIZE_OPTIONS);
}

export async function htmlToMarkdown(html: string): Promise<string> {
  // Step 1: Sanitize
  const clean = sanitizeEmailHtml(html);

  // Step 2: Convert to markdown
  const td = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
  });

  // Override list item rule to use single space after bullet marker
  td.addRule("listItem", {
    filter: "li",
    replacement: (content, _node, options) => {
      const marker = `${options.bulletListMarker} `;
      const indented = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/gm, "\n    ");
      return `${marker}${indented}${content.match(/\n+$/) ? "\n\n" : "\n"}`;
    },
  });

  let markdown = td.turndown(clean);

  // Step 3: Replace images
  // ![alt](url) → [Image: alt], ![](url) → removed
  markdown = markdown.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => {
    return alt ? `[Image: ${alt}]` : "";
  });

  // Step 3b: Remove ad images and logos (standalone or link-wrapped)
  // [[Image: Ad]](url) or [Image: Ad] — exact match
  // [[Image: *Logo]](url) or [Image: *Logo] — alt text ending in "Logo"
  markdown = markdown.replace(/\[?\[Image: (?:Ad|[^\]]*Logo)\]\]?(?:\([^)]*\))?/g, "");

  // Step 4: Resolve redirect URLs
  // Use ](url) pattern to catch nested brackets like [[Image: alt]](url)
  const urlPattern = /\]\((https?:\/\/[^)]+)\)/g;
  const urlMatches = [...markdown.matchAll(urlPattern)];
  if (urlMatches.length > 0) {
    // Filter out SSRF-risky targets (private IPs, localhost, reserved hostnames)
    // before they enter the resolve pool — they stay in the markdown as-is.
    const linked = [...new Set(urlMatches.map((m) => m[1]))];
    const resolved = await resolveUrls(linked.filter((u) => !isBlockedUrl(u)));
    markdown = replaceUrls(markdown, linked, resolved);
  }

  // Step 5: Strip tracking params from all URLs
  const paramPattern = /\(https?:\/\/[^)]+\)/g;
  const paramMatches = [...markdown.matchAll(paramPattern)];
  if (paramMatches.length > 0) {
    const urls = [...new Set(paramMatches.map((m) => m[0].slice(1, -1)))];
    const cleaned = await Promise.all(urls.map((u) => cleanUrl(u)));
    const urlMap = new Map(urls.map((u, i) => [u, cleaned[i]]));
    for (const [original, clean] of urlMap) {
      if (original !== clean) {
        markdown = markdown.replaceAll(original, clean);
      }
    }
  }

  // Step 6: Post-process — collapse excessive newlines
  markdown = markdown.replace(/\n{3,}/g, "\n\n").trim();

  return markdown;
}

/**
 * Puts each link's destination in its place, in one pass and longest link
 * first. One link can be the start of another (`https://a.example/` and
 * `https://a.example/t/1`): replacing them one after the other would rewrite
 * the start of the longer one whenever the shorter one came first.
 */
function replaceUrls(markdown: string, linked: string[], resolved: Map<string, string>): string {
  if (![...resolved].some(([original, final]) => original !== final)) return markdown;
  const anyLink = [...linked]
    .sort((a, b) => b.length - a.length)
    .map((url) => url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return markdown.replace(new RegExp(anyLink, "g"), (url) => resolved.get(url) ?? url);
}

type FetchResult =
  | { url: string; resolved: string; status: "ok"; lasting: boolean }
  | { url: string; resolved: string; status: "timeout" }
  | { url: string; resolved: string; status: "error"; error: string };

const POOL_SIZE = 10;
const MAX_ATTEMPTS = 3;
const DEFAULT_TIMEOUT = 10000;

/** Long enough to read a message, come back to it and act on it. */
const REMEMBER_RESOLVED_MS = 60 * 60 * 1000;
/** Short, because a host that was down may be back. */
const REMEMBER_TIMEOUT_MS = 5 * 60 * 1000;
/** With the length limit, at most about 8 MB; a newsletter's links take about 20 KB. */
const REMEMBER_MAX_LINKS = 2000;
const REMEMBER_MAX_CHARS = 4096;

/**
 * Where links led, kept in memory between calls.
 *
 * Reading a message again would otherwise GET every link in it again, which
 * takes seconds, and asks a link that works only once after it was used up.
 */
class LinkMemory {
  /** In the order the lookups finished, which is the order they are forgotten in. */
  private known = new Map<string, { resolved: string; expires: number }>();
  /** Fetches running now, so that two calls rendering the same message share them. */
  readonly inFlight = new Map<string, Promise<FetchResult>>();

  remember(url: string, resolved: string, ttlMs: number): void {
    if (url.length + resolved.length > REMEMBER_MAX_CHARS) return;
    // A URL matched out of a message is a slice that keeps the whole message
    // in memory. The round trip makes a copy of just the URL.
    const key = Buffer.from(url).toString();
    this.known.delete(key);
    this.known.set(key, {
      resolved: resolved === url ? key : resolved,
      expires: Date.now() + ttlMs,
    });
    if (this.known.size > REMEMBER_MAX_LINKS) {
      this.known.delete(this.known.keys().next().value as string);
    }
  }

  /** The links among `urls` whose answer is known. */
  recall(urls: string[]): Map<string, string> {
    const found = new Map<string, string>();
    const now = Date.now();
    for (const url of urls) {
      const link = this.known.get(url);
      if (!link) continue;
      if (link.expires <= now) this.known.delete(url);
      else found.set(url, link.resolved);
    }
    return found;
  }
}

/**
 * Whether an answer will still hold on the next read. A host that is limiting
 * requests or failing may answer in place of the redirect it would normally
 * give, so its answer is used now, as always, but asked for again next time.
 */
function isLasting(url: string, res: Response): boolean {
  if (res.status >= 200 && res.status < 300) return true;
  // Many sites refuse a client that is not a browser. The redirect that led
  // there is known all the same.
  return res.url !== url && [401, 403, 404, 405, 406, 410].includes(res.status);
}

const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".lan", ".home", ".arpa"];

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

/**
 * Guard against SSRF via email-embedded links. Checks the *initial* URL only —
 * redirect hops and DNS rebinding are not inspected (accepted residual risk;
 * set URL_RESOLVE_DISABLE=1 to turn off resolution entirely).
 */
export function isBlockedUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return true;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || !host.includes(".")) return true;
  if (BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (isPrivateIpv4(host)) return true;
  if (host.includes(":")) {
    // IPv6 literal (brackets already stripped). Any dot-free host is already
    // blocked above by the single-label check, but these explicit rules also
    // catch dotted forms — e.g. ::ffff:169.254.169.254 — that some runtimes
    // preserve instead of normalizing to hex (::ffff:a9fe:a9fe).
    if (host === "::1") return true; // loopback
    if (/^fe[89ab][0-9a-f]:/i.test(host)) return true; // link-local fe80::/10
    if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true; // unique-local fc00::/7
    // IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:hhhh:hhhh) — unwrap and re-check.
    const mapped = /^::ffff:(.+)$/i.exec(host);
    if (mapped) {
      const tail = mapped[1];
      let ipv4: string | undefined;
      if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) {
        ipv4 = tail;
      } else {
        const hx = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
        if (hx) {
          const hi = Number.parseInt(hx[1], 16);
          const lo = Number.parseInt(hx[2], 16);
          ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        }
      }
      if (ipv4 && isPrivateIpv4(ipv4)) return true;
    }
  }
  return false;
}

async function fetchOne(
  url: string,
  timeoutMs: number,
  log: (msg: string) => void,
  dispatcher?: ProxyAgent,
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    // `dispatcher` is undici's, which Node's global fetch accepts. The key is
    // omitted rather than passed as undefined when resolving directly, so the
    // unproxied request is byte-for-byte what it was before.
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      ...(dispatcher ? { dispatcher } : {}),
    } as RequestInit);
    clearTimeout(timer);
    controller.abort();
    const elapsed = Date.now() - start;
    if (url !== res.url) {
      log(`RESOLVE ${url} → ${res.url} (${elapsed}ms)`);
    }
    return { url, resolved: res.url, status: "ok", lasting: isLasting(url, res) };
  } catch (err) {
    clearTimeout(timer);
    const elapsed = Date.now() - start;
    if (err instanceof Error && err.name === "AbortError") {
      log(`TIMEOUT ${url} after ${timeoutMs}ms (elapsed ${elapsed}ms, kept original)`);
      return { url, resolved: url, status: "timeout" };
    }
    const reason = err instanceof Error ? err.message : String(err);
    log(`ERROR ${url} ${reason} (${elapsed}ms, kept original)`);
    return { url, resolved: url, status: "error", error: reason };
  }
}

async function pooledResolve(
  urls: string[],
  concurrency: number,
  fetchFn: (url: string) => Promise<FetchResult>,
): Promise<FetchResult[]> {
  if (urls.length === 0) return [];

  const results: FetchResult[] = [];
  const queue = [...urls];
  const inFlight = new Map<Promise<FetchResult>, number>();

  function startNext(): void {
    if (queue.length === 0) return;
    const url = queue.shift()!;
    // promise is referenced inside callbacks — safe because they run asynchronously,
    // after inFlight.set(promise, 1) has executed
    const promise = fetchFn(url)
      .then((result) => {
        inFlight.delete(promise);
        results.push(result);
        return result;
      })
      .catch((err) => {
        // Safety net — fetchOne should never reject, but guard against it
        inFlight.delete(promise);
        const fallback: FetchResult = { url, resolved: url, status: "error", error: String(err) };
        results.push(fallback);
        return fallback;
      });
    inFlight.set(promise, 1);
  }

  // Fill initial slots
  const initialBatch = Math.min(concurrency, queue.length);
  for (let i = 0; i < initialBatch; i++) {
    startNext();
  }

  // Process remaining URLs as slots free up
  while (inFlight.size > 0) {
    await Promise.race([...inFlight.keys()]);
    // Slot freed — fill it
    while (inFlight.size < concurrency && queue.length > 0) {
      startNext();
    }
  }

  return results;
}

async function resolveUrls(urls: string[]): Promise<Map<string, string>> {
  if (process.env.URL_RESOLVE_DISABLE === "1" || process.env.URL_RESOLVE_DISABLE === "true") {
    // Kill switch: skip all network resolution entirely (no fetches at all).
    // Markdown conversion still proceeds; links stay as their original URLs.
    return new Map();
  }

  const { route, links } = proxyRoute();
  if (route.kind === "broken") {
    // Fail closed. Resolving direct here would hand this machine's IP to every
    // host an email links to, which is what the proxy was configured to stop.
    const remedy = "Fix the proxy URL, or unset the variable to resolve links directly.";
    console.error(
      `[email-mcp] URL_RESOLVE_PROXY is set but unusable (${route.reason}); link resolution is disabled. ${remedy}`,
    );
    return new Map();
  }
  const dispatcher = route.kind === "proxied" ? route.dispatcher : undefined;

  const debug = process.env.DEBUG_URL_RESOLVE === "1";
  const timeoutMs = debug
    ? Number.parseInt(process.env.URL_RESOLVE_TIMEOUT || String(DEFAULT_TIMEOUT), 10)
    : DEFAULT_TIMEOUT;
  const logFile = process.env.URL_RESOLVE_LOG || "/tmp/url-resolve.log";
  const log = debug
    ? (msg: string) => {
        const line = `[url-resolve] ${new Date().toISOString()} ${msg}\n`;
        try {
          appendFileSync(logFile, line);
        } catch {
          process.stderr.write(line);
        }
      }
    : (_msg: string) => {};

  const fetchShared = (url: string): Promise<FetchResult> => {
    const running = links.inFlight.get(url);
    if (running) return running;
    const started = fetchOne(url, timeoutMs, log, dispatcher)
      .then((result) => {
        if (result.status === "ok" && result.lasting) {
          links.remember(url, result.resolved, REMEMBER_RESOLVED_MS);
        }
        return result;
      })
      .finally(() => links.inFlight.delete(url));
    links.inFlight.set(url, started);
    return started;
  };

  const resolved = links.recall(urls);
  const remembered = resolved.size;
  let remaining = urls.filter((url) => !resolved.has(url));
  let totalResolved = 0;
  let totalErrors = 0;
  let retryRounds = 0;

  for (let attempt = 0; attempt < MAX_ATTEMPTS && remaining.length > 0; attempt++) {
    if (attempt > 0) retryRounds++;

    const results = await pooledResolve(remaining, POOL_SIZE, fetchShared);

    const timedOut: string[] = [];
    for (const r of results) {
      if (r.status === "ok") {
        resolved.set(r.url, r.resolved);
        totalResolved++;
      } else if (r.status === "timeout") {
        timedOut.push(r.url);
        // Set fallback now — will be overwritten if a later attempt succeeds
        resolved.set(r.url, r.resolved);
      } else {
        // Permanent error — don't retry
        resolved.set(r.url, r.resolved);
        totalErrors++;
      }
    }

    remaining = timedOut;
  }

  // remaining = URLs still timed out after all attempts. Each cost up to
  // MAX_ATTEMPTS × the timeout; the next read should not pay that again. An
  // answer another call got in the meantime stands.
  const answered = links.recall(remaining);
  for (const url of remaining) {
    if (!answered.has(url)) links.remember(url, url, REMEMBER_TIMEOUT_MS);
  }

  if (debug) {
    const retryInfo =
      retryRounds > 0 ? `, ${retryRounds} retry round${retryRounds > 1 ? "s" : ""}` : "";
    log(
      `Summary: ${totalResolved}/${urls.length} resolved, ${remaining.length} timeout (${timeoutMs}ms), ${totalErrors} errors${retryInfo}${remembered > 0 ? `, ${remembered} remembered` : ""}`,
    );
  }

  return resolved;
}
