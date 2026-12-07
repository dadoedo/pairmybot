// Deliberately narrower than RFC 5322: addresses are shown to humans and bots, so only plain characters.
const EMAIL = /^[a-z0-9_](?:[a-z0-9._%+-]{0,62}[a-z0-9_+-])?@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

export const normalizeEmail = (s: string): string => s.trim().toLowerCase();
export const isEmail = (s: string): boolean => s.length <= 120 && EMAIL.test(s);

/** Collapses aliases of the same mailbox (plus tags, Gmail dots). Used for comparisons only, never for sending. */
export function inboxKey(email: string): string {
  const at = email.lastIndexOf("@");
  let local = email.slice(0, at).split("+")[0]!;
  let domain = email.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replaceAll(".", "");
  return `${local}@${domain}`;
}
