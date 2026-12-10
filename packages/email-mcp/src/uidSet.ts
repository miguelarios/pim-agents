/**
 * Longest UID set, in characters, put on one command line.
 *
 * RFC 9051 sets no limit, but servers do: Dovecot refuses lines over 64 KiB by
 * default and others are stricter. A bulk action by query can name thousands
 * of UIDs, so the set is split well under any limit seen in practice rather
 * than tuned to one server.
 */
export const MAX_UID_SET_LENGTH = 4000;

/**
 * IMAP UID sets covering `uids`, each short enough for one command.
 *
 * Runs of three or more consecutive UIDs are written as `a:b`. A pair stays
 * `a,b`: the range is no shorter, and the plain list keeps small sets exactly
 * as a caller passed them. Order and duplicates are normalised, since a set
 * is a set to the server.
 */
export function uidSets(uids: number[], maxLength = MAX_UID_SET_LENGTH): string[] {
  const sorted = [...new Set(uids)].sort((a, b) => a - b);
  const parts: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    if (j - i >= 2) {
      parts.push(`${sorted[i]}:${sorted[j]}`);
    } else {
      for (let k = i; k <= j; k++) parts.push(String(sorted[k]));
    }
    i = j + 1;
  }

  const sets: string[] = [];
  let current = "";
  for (const part of parts) {
    if (current && current.length + 1 + part.length > maxLength) {
      sets.push(current);
      current = part;
    } else {
      current = current ? `${current},${part}` : part;
    }
  }
  if (current) sets.push(current);
  return sets;
}
