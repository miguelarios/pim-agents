import { createHash } from "node:crypto";

const STYLE = `
body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem;color:#1f2328;background:#fff}
h1{font-size:1.35rem;line-height:1.3}
button{font:inherit;font-weight:600;padding:.65rem 1.1rem;border:0;border-radius:.4rem;color:#fff;background:#1f2328;cursor:pointer}
button:focus-visible{outline:3px solid #0969da;outline-offset:2px}
.note{color:#59636e;font-size:.9rem}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}button{color:#0d1117;background:#e6edf3}.note{color:#9198a1}}
`;
const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64");

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * @param formAction CSP sources the page's form may end up at. Browsers apply
 *   `form-action` to every redirect that follows a submission, so it has to
 *   name each stop of the sign-in, not only this server.
 */
function page(status: number, title: string, body: string, formAction = "'none'"): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    },
  );
}

export function messagePage(status: number, title: string, message: string): Response {
  return page(status, title, `<p>${escapeHtml(message)}</p>`);
}

/** Names the app and where it returns to, so a link someone else sent is recognisable. */
export function consentPage(options: {
  serverName: string;
  clientName: string;
  redirectUri: URL;
  loopback: boolean;
  request: string;
  action: string;
}): Response {
  const { serverName, clientName, redirectUri, loopback, request, action } = options;
  const destination = loopback
    ? `an app on this computer (<strong>${escapeHtml(redirectUri.host)}</strong>). Continue only if you just started connecting one.`
    : `<strong>${escapeHtml(redirectUri.host)}</strong>.`;
  // A CSP source cannot be an IPv6 address, so that one is allowed by scheme.
  const returnsTo = redirectUri.hostname.startsWith("[") ? "http:" : redirectUri.origin;
  return page(
    200,
    `Connect to ${serverName}?`,
    `<p>An app calling itself <strong>${escapeHtml(clientName)}</strong> wants to use this server. Access goes to ${destination}</p>
<form method="post" action="${escapeHtml(action)}"><input type="hidden" name="request" value="${escapeHtml(request)}"><button type="submit">Continue with GitHub</button></form>
<p class="note">GitHub only confirms who you are. If you did not start this, close the page.</p>`,
    `'self' https://github.com ${returnsTo}`,
  );
}
