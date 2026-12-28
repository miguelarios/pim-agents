import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CardDavConfig, loadCardDavConfig, loadEmailConfig } from "../config.js";

describe("loadCardDavConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("loads valid CardDAV config from env vars", () => {
    vi.stubEnv(
      "CARDDAV_URL",
      "https://cloud.example.com/remote.php/dav/addressbooks/users/miguel/",
    );
    vi.stubEnv("CARDDAV_USER", "miguel");
    vi.stubEnv("CARDDAV_PASS", "secret-app-password");

    const config = loadCardDavConfig();
    expect(config.url).toBe("https://cloud.example.com/remote.php/dav/addressbooks/users/miguel/");
    expect(config.username).toBe("miguel");
    expect(config.password).toBe("secret-app-password");
  });

  it("throws ConfigurationError when CARDDAV_URL is missing", () => {
    vi.stubEnv("CARDDAV_USER", "miguel");
    vi.stubEnv("CARDDAV_PASS", "secret");
    delete process.env.CARDDAV_URL;

    expect(() => loadCardDavConfig()).toThrow("CARDDAV_URL");
  });

  it("throws ConfigurationError when CARDDAV_USER is missing", () => {
    vi.stubEnv("CARDDAV_URL", "https://cloud.example.com/dav/");
    vi.stubEnv("CARDDAV_PASS", "secret");
    delete process.env.CARDDAV_USER;

    expect(() => loadCardDavConfig()).toThrow("CARDDAV_USER");
  });

  it("throws ConfigurationError when CARDDAV_PASS is missing", () => {
    vi.stubEnv("CARDDAV_URL", "https://cloud.example.com/dav/");
    vi.stubEnv("CARDDAV_USER", "miguel");
    delete process.env.CARDDAV_PASS;

    expect(() => loadCardDavConfig()).toThrow("CARDDAV_PASS");
  });

  it("throws ConfigurationError when CARDDAV_URL is not a valid URL", () => {
    vi.stubEnv("CARDDAV_URL", "not-a-url");
    vi.stubEnv("CARDDAV_USER", "miguel");
    vi.stubEnv("CARDDAV_PASS", "secret");

    expect(() => loadCardDavConfig()).toThrow();
  });
});

describe("loadEmailConfig Sent folder", () => {
  beforeEach(() => {
    vi.stubEnv("IMAP_HOST", "imap.example.com");
    vi.stubEnv("IMAP_USER", "delegate@example.com");
    vi.stubEnv("IMAP_PASS", "imap-password");
    vi.stubEnv("SMTP_HOST", "smtp.example.com");
    vi.stubEnv("SMTP_USER", "sales@example.com");
    vi.stubEnv("SMTP_PASS", "smtp-password");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("preserves the exact path of an explicitly configured folder", () => {
    vi.stubEnv("EMAIL_SENT_FOLDER", "Shared/sales@example.com/Sent Mails");
    expect(loadEmailConfig().sentFolder).toBe("Shared/sales@example.com/Sent Mails");
  });

  it.each([undefined, ""])("leaves Sent discovery enabled for %j", (value) => {
    vi.stubEnv("EMAIL_SENT_FOLDER", value);
    expect(loadEmailConfig().sentFolder).toBeUndefined();
  });

  it("gives provider-side filing precedence", () => {
    vi.stubEnv("EMAIL_SENT_FOLDER", "Shared/sales@example.com/Sent");
    vi.stubEnv("SMTP_AUTO_SENT", "true");
    expect(loadEmailConfig()).toMatchObject({ autoSent: true, sentFolder: undefined });
  });

  it.each(["   ", "Sent\nOther"])("rejects an invalid path %j", (value) => {
    vi.stubEnv("EMAIL_SENT_FOLDER", value);
    expect(() => loadEmailConfig()).toThrow("EMAIL_SENT_FOLDER");
  });
});
