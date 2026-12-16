import type { ToolServer } from '../conversation/ports.ts';
import { isRecord } from '../json.ts';

/** The tool of Twake Mail's server that lists the mailboxes. */
export const LIST_MAILBOXES_TOOL = 'list_mailboxes';

/** The role that Twake Mail gives the inbox among the mailboxes. */
const INBOX_ROLE = 'inbox';

/**
 * How many times to ask for the mailboxes. A fresh server sometimes answers its first call with an
 * error, which comes back as content, not as a failed call: 2 end-to-end runs of 10 on 2026-12-16
 * stopped at the first read of a fresh server, which did not give JSON.
 */
const LIST_MAILBOXES_ATTEMPTS = 2;

/**
 * The id of Twake Mail's inbox, or why it was not found. The reason never quotes what the server
 * said, as an error or a mailbox may hold the presenter's mail.
 */
export type InboxIdResult =
  { readonly ok: true; readonly id: string } | { readonly ok: false; readonly error: string };

/** What a call of the listing gave: the mailboxes, or why it gave none. */
type MailboxListing =
  | { readonly ok: true; readonly mailboxes: readonly unknown[] }
  | { readonly ok: false; readonly error: string };

/**
 * Asks Twake Mail's server for its inbox, and gives its id. The call keeps the server's own time
 * for a call: the first list_mailboxes of a fresh server took 0.48 to 2.9 s in 7 rounds on
 * 2026-12-16, under the 5 s of tools.timeoutMs. A call that fails or times out, or whose answer is
 * no list of mailboxes, is made once more. A list that holds no inbox is the server's answer, so
 * it is not.
 */
export async function fetchInboxId(server: ToolServer): Promise<InboxIdResult> {
  let listing = await fetchMailboxListing(server);
  for (let attempt = 2; !listing.ok && attempt <= LIST_MAILBOXES_ATTEMPTS; attempt += 1) {
    listing = await fetchMailboxListing(server);
  }
  if (!listing.ok) {
    return listing;
  }
  const id = findInboxId(listing.mailboxes);
  return id === null
    ? { ok: false, error: `${LIST_MAILBOXES_TOOL} listed no inbox` }
    : { ok: true, id };
}

async function fetchMailboxListing(server: ToolServer): Promise<MailboxListing> {
  const result = await server.callTool(LIST_MAILBOXES_TOOL, { role: INBOX_ROLE });
  if (!result.ok) {
    // The text of a failure may be the server's own message, which may quote the mail.
    return { ok: false, error: `${LIST_MAILBOXES_TOOL} failed or timed out` };
  }
  const mailboxes = parseMailboxes(result.content);
  return mailboxes === null
    ? { ok: false, error: `${LIST_MAILBOXES_TOOL} gave no list of mailboxes` }
    : { ok: true, mailboxes };
}

/** The mailboxes that a listing gave, or null when what it gave is not a JSON list. */
function parseMailboxes(content: string): readonly unknown[] | null {
  try {
    const mailboxes: unknown = JSON.parse(content);
    return Array.isArray(mailboxes) ? mailboxes : null;
  } catch {
    // The parser's own error would quote what the mailboxes hold.
    return null;
  }
}

/** The id of the mailbox that has the role of the inbox, or null when none does or it has no id. */
function findInboxId(mailboxes: readonly unknown[]): string | null {
  const inbox = mailboxes.find((mailbox) => isRecord(mailbox) && mailbox.role === INBOX_ROLE);
  return isRecord(inbox) && typeof inbox.id === 'string' && inbox.id !== '' ? inbox.id : null;
}
