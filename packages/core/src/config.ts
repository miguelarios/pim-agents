import * as v from "valibot";
import { ConfigurationError } from "./errors.js";

export interface CardDavConfig {
  url: string;
  username: string;
  password: string;
}

const CardDavEnvSchema = v.object({
  CARDDAV_URL: v.pipe(
    v.string("CARDDAV_URL is required"),
    v.url("CARDDAV_URL must be a valid URL"),
  ),
  CARDDAV_USER: v.pipe(
    v.string("CARDDAV_USER is required"),
    v.minLength(1, "CARDDAV_USER cannot be empty"),
  ),
  CARDDAV_PASS: v.pipe(
    v.string("CARDDAV_PASS is required"),
    v.minLength(1, "CARDDAV_PASS cannot be empty"),
  ),
});

export function loadCardDavConfig(): CardDavConfig {
  const env = {
    CARDDAV_URL: process.env.CARDDAV_URL,
    CARDDAV_USER: process.env.CARDDAV_USER,
    CARDDAV_PASS: process.env.CARDDAV_PASS,
  };

  try {
    const validated = v.parse(CardDavEnvSchema, env);
    return {
      url: validated.CARDDAV_URL,
      username: validated.CARDDAV_USER,
      password: validated.CARDDAV_PASS,
    };
  } catch (error) {
    if (v.isValiError(error)) {
      const messages = error.issues.map((issue) => {
        const path = issue.path?.map((p) => p.key).join(".") ?? "unknown";
        return `${path}: ${issue.message}`;
      });
      throw new ConfigurationError(`Config validation failed: ${messages.join("; ")}`);
    }
    throw error;
  }
}

export interface CalDavAccount {
  id: string;
  url: string;
  username: string;
  password: string;
}

export interface CalDavConfig {
  accounts: CalDavAccount[];
}

export function loadCalDavConfig(): CalDavConfig {
  const prefix = "CALDAV_";
  const suffix = "_URL";
  const accounts: CalDavAccount[] = [];

  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith(prefix) &&
      key.endsWith(suffix) &&
      key.length > prefix.length + suffix.length
    ) {
      const id = key.slice(prefix.length, -suffix.length).toLowerCase();
      const url = process.env[key] ?? "";
      const user = process.env[`${prefix}${key.slice(prefix.length, -suffix.length)}_USER`] ?? "";
      const pass = process.env[`${prefix}${key.slice(prefix.length, -suffix.length)}_PASS`] ?? "";

      const errors: string[] = [];
      if (!url) errors.push(`CALDAV_${id.toUpperCase()}_URL is required`);
      else {
        try {
          new URL(url);
        } catch {
          errors.push(`CALDAV_${id.toUpperCase()}_URL must be a valid URL`);
        }
      }
      if (!user) errors.push(`CALDAV_${id.toUpperCase()}_USER is required`);
      if (!pass) errors.push(`CALDAV_${id.toUpperCase()}_PASS is required`);

      if (errors.length > 0) {
        throw new ConfigurationError(`Config validation failed: ${errors.join("; ")}`);
      }

      accounts.push({ id, url, username: user, password: pass });
    }
  }

  if (accounts.length === 0) {
    throw new ConfigurationError(
      "No CalDAV accounts found. Set CALDAV_<ID>_URL, CALDAV_<ID>_USER, and CALDAV_<ID>_PASS environment variables.",
    );
  }

  return { accounts };
}

export interface EmailConfig {
  imap: {
    host: string;
    port: number;
    user: string;
    pass: string;
    secure: boolean;
  };
  smtp: {
    host: string;
    port: number;
    user: string;
    pass: string;
    secure: boolean;
  };
  fromName?: string;
  autoSent?: boolean;
  sentFolder?: string;
  allowedFrom?: string[];
}

const EmailEnvSchema = v.object({
  IMAP_HOST: v.pipe(v.string("IMAP_HOST is required"), v.minLength(1, "IMAP_HOST cannot be empty")),
  IMAP_USER: v.pipe(v.string("IMAP_USER is required"), v.minLength(1, "IMAP_USER cannot be empty")),
  IMAP_PASS: v.pipe(v.string("IMAP_PASS is required"), v.minLength(1, "IMAP_PASS cannot be empty")),
  SMTP_HOST: v.pipe(v.string("SMTP_HOST is required"), v.minLength(1, "SMTP_HOST cannot be empty")),
  SMTP_USER: v.pipe(v.string("SMTP_USER is required"), v.minLength(1, "SMTP_USER cannot be empty")),
  SMTP_PASS: v.pipe(v.string("SMTP_PASS is required"), v.minLength(1, "SMTP_PASS cannot be empty")),
});

export function loadEmailConfig(): EmailConfig {
  const env = {
    IMAP_HOST: process.env.IMAP_HOST,
    IMAP_USER: process.env.IMAP_USER,
    IMAP_PASS: process.env.IMAP_PASS,
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
  };

  try {
    const validated = v.parse(EmailEnvSchema, env);
    const imapPort = Number.parseInt(process.env.IMAP_PORT || "993", 10);
    const smtpPort = Number.parseInt(process.env.SMTP_PORT || "465", 10);
    const autoSent = process.env.SMTP_AUTO_SENT === "true";
    const sentFolder = autoSent ? undefined : process.env.EMAIL_SENT_FOLDER || undefined;
    if (sentFolder && (!sentFolder.trim() || /\p{Cc}/u.test(sentFolder))) {
      throw new ConfigurationError(
        "EMAIL_SENT_FOLDER must be a mailbox path without control characters",
      );
    }

    return {
      imap: {
        host: validated.IMAP_HOST,
        port: Number.isNaN(imapPort) ? 993 : imapPort,
        user: validated.IMAP_USER,
        pass: validated.IMAP_PASS,
        secure: process.env.IMAP_SECURE !== "false",
      },
      smtp: {
        host: validated.SMTP_HOST,
        port: Number.isNaN(smtpPort) ? 465 : smtpPort,
        user: validated.SMTP_USER,
        pass: validated.SMTP_PASS,
        secure: process.env.SMTP_SECURE !== "false",
      },
      fromName: process.env.SMTP_FROM_NAME || undefined,
      autoSent,
      sentFolder,
      allowedFrom: (process.env.SMTP_ALLOWED_FROM || "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    };
  } catch (error) {
    if (v.isValiError(error)) {
      const messages = error.issues.map((issue) => {
        const path = issue.path?.map((p) => p.key).join(".") ?? "unknown";
        return `${path}: ${issue.message}`;
      });
      throw new ConfigurationError(`Config validation failed: ${messages.join("; ")}`);
    }
    throw error;
  }
}
