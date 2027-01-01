import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Turns small JSON values into opaque strings only this server can read or make
 * (AES-256-GCM), so the sign-in flow needs no database.
 *
 * The key is derived per `scope` and per `kind`. A value sealed as one kind
 * never opens as another (an authorization code is not an access token), and
 * servers that share a secret but not a public URL cannot read each other's.
 */
export class Sealer {
  private readonly keys = new Map<string, Buffer>();

  constructor(
    private readonly secret: string,
    private readonly scope: string,
  ) {}

  private key(kind: string): Buffer {
    let key = this.keys.get(kind);
    if (!key) {
      key = Buffer.from(hkdfSync("sha256", this.secret, this.scope, `pim-mcp/${kind}`, 32));
      this.keys.set(kind, key);
    }
    return key;
  }

  seal(kind: string, value: object): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key(kind), iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
  }

  /** The sealed value, or `undefined` for anything this server did not seal as `kind`. */
  open<T>(kind: string, sealed: string): T | undefined {
    const raw = Buffer.from(sealed, "base64url");
    if (raw.length <= IV_BYTES + TAG_BYTES) return undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key(kind), raw.subarray(0, IV_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAuthTag(raw.subarray(-TAG_BYTES));
      const body = Buffer.concat([
        decipher.update(raw.subarray(IV_BYTES, -TAG_BYTES)),
        decipher.final(),
      ]);
      return JSON.parse(body.toString("utf8")) as T;
    } catch {
      return undefined;
    }
  }
}
