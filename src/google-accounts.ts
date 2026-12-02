// Second org sweep: every explicit ForwardEmail alias on FE_DOMAIN that also
// has a Google account for the same address, whether that account is in our
// Workspace (user, user alias, group, group alias) or an unmanaged personal
// account on our verified domain. Built from full listings joined in memory.

import { PublicError, type Env } from "./env";
import { listForwardEmailAliases } from "./forwardemail";
import { listDirectoryGroups, listDirectoryUsers, listUnmanagedAccounts, type InvitationState } from "./google";

export type GoogleAccountKind = "user" | "user-alias" | "group" | "group-alias" | "unmanaged";

export interface GoogleAccountRow {
  forwardEmailAlias: string;
  aliasEnabled: boolean | null;
  forwardEmailRecipients: string[];
  googleKind: GoogleAccountKind;
  /** User's primary email, group email, or the unmanaged account's email. */
  googleAccount: string;
  googleName: string | null;
  /** "suspended" / "archived" for Workspace users, invitation state for unmanaged accounts. */
  googleStatus: string | null;
  /**
   * Where mail to the linux.com address goes: an address that exists in our
   * Workspace is delivered by Google (routing takes priority over
   * ForwardEmail); a personal Google login doesn't change mail routing.
   */
  receivesMail: "google-workspace" | "forwardemail";
}

export interface GoogleAccountsReport {
  generatedAt: string;
  domain: string;
  stats: {
    forwardEmailAliases: number;
    forwardEmailAliasesSkipped: number;
    /** X-Item-Count from ForwardEmail; if it differs from forwardEmailAliases the alias list was incomplete. */
    forwardEmailReportedTotal: number | null;
    withGoogleAccount: number;
    inWorkspace: number;
    users: number;
    userAliases: number;
    groups: number;
    groupAliases: number;
    unmanaged: number;
    /** Unmanaged personal accounts on the domain (accepted invitations excluded), matched to an alias or not. */
    unmanagedOnDomain: number;
    workspaceUsersListed: number;
    workspaceGroupsListed: number;
    durationMs: number;
  };
  /** Whether the unmanaged-account listing (Cloud Identity) worked. */
  unmanagedCheck: { status: "ok" } | { status: "unavailable"; error: string };
  rows: GoogleAccountRow[];
}

interface Holder {
  kind: GoogleAccountKind;
  account: string;
  name: string | null;
  status: string | null;
}

const isPlainName = (name: string) => name.length > 0 && !name.includes("*") && !name.startsWith("/");

const STATE_LABEL: Record<InvitationState, string> = {
  NOT_YET_SENT: "not invited",
  INVITED: "invited",
  ACCEPTED: "invitation accepted",
  DECLINED: "invitation declined",
  STATE_UNSPECIFIED: "unknown",
};

export async function runGoogleAccountsSweep(env: Env, now: () => number = Date.now): Promise<GoogleAccountsReport> {
  const started = now();
  const domain = env.FE_DOMAIN.toLowerCase();
  const suffix = `@${domain}`;

  const [fe, users, groups, unmanaged] = await Promise.all([
    listForwardEmailAliases(env),
    listDirectoryUsers(env, { activeOnly: false }),
    listDirectoryGroups(env),
    // Optional: needs the Cloud Identity delegation; report without it if it fails.
    listUnmanagedAccounts(env).then(
      (r) => ({ ok: true as const, ...r }),
      (err: unknown) => ({ ok: false as const, error: err instanceof PublicError ? err.message : "Unexpected error" }),
    ),
  ]);

  // Every @FE_DOMAIN address that exists in Google, Workspace first so an
  // address that is both managed and unmanaged reports the managed owner.
  const holders = new Map<string, Holder>();
  const claim = (address: string, holder: Holder) => {
    const a = address.trim().toLowerCase();
    if (a.endsWith(suffix) && !holders.has(a)) holders.set(a, holder);
  };
  for (const u of users.users) {
    const status = u.suspended ? "suspended" : u.archived ? "archived" : null;
    claim(u.primaryEmail, { kind: "user", account: u.primaryEmail, name: u.fullName, status });
    for (const a of u.aliases) claim(a, { kind: "user-alias", account: u.primaryEmail, name: u.fullName, status });
  }
  for (const g of groups.groups) {
    claim(g.email, { kind: "group", account: g.email, name: g.name, status: null });
    for (const a of g.aliases) claim(a, { kind: "group-alias", account: g.email, name: g.name, status: null });
  }
  let unmanagedOnDomain = 0;
  if (unmanaged.ok) {
    for (const acct of unmanaged.accounts) {
      // An ACCEPTED invitation means the account has joined the Workspace and
      // is managed now; it is not a personal account.
      if (acct.state === "ACCEPTED") continue;
      if (!acct.email.endsWith(suffix)) continue;
      unmanagedOnDomain++;
      claim(acct.email, { kind: "unmanaged", account: acct.email, name: null, status: STATE_LABEL[acct.state] ?? acct.state });
    }
  }

  const rows: GoogleAccountRow[] = [];
  let skipped = 0;
  for (const alias of fe.aliases) {
    const name = alias.name.trim().toLowerCase();
    if (!isPlainName(name)) {
      skipped++;
      continue;
    }
    const holder = holders.get(`${name}${suffix}`);
    if (!holder) continue;
    rows.push({
      forwardEmailAlias: `${alias.name}@${env.FE_DOMAIN}`,
      aliasEnabled: alias.enabled,
      forwardEmailRecipients: alias.recipients,
      googleKind: holder.kind,
      googleAccount: holder.account,
      googleName: holder.name,
      googleStatus: holder.status,
      receivesMail: holder.kind === "unmanaged" ? "forwardemail" : "google-workspace",
    });
  }
  rows.sort((a, b) => a.forwardEmailAlias.localeCompare(b.forwardEmailAlias));

  const count = (k: GoogleAccountKind) => rows.filter((r) => r.googleKind === k).length;
  return {
    generatedAt: new Date(started).toISOString(),
    domain,
    stats: {
      forwardEmailAliases: fe.aliases.length,
      forwardEmailAliasesSkipped: skipped,
      forwardEmailReportedTotal: fe.reportedTotal,
      withGoogleAccount: rows.length,
      inWorkspace: rows.filter((r) => r.googleKind !== "unmanaged").length,
      users: count("user"),
      userAliases: count("user-alias"),
      groups: count("group"),
      groupAliases: count("group-alias"),
      unmanaged: count("unmanaged"),
      unmanagedOnDomain,
      workspaceUsersListed: users.users.length,
      workspaceGroupsListed: groups.groups.length,
      durationMs: now() - started,
    },
    unmanagedCheck: unmanaged.ok ? { status: "ok" } : { status: "unavailable", error: unmanaged.error },
    rows,
  };
}

/** runGoogleAccountsSweep plus the audit log (counts only, no addresses). */
export async function performGoogleAccountsSweep(env: Env, actor: string, via: "web" | "mcp" = "web") {
  const report = await runGoogleAccountsSweep(env);
  console.log(
    JSON.stringify({ event: "google_accounts_sweep", actor, via, unmanagedCheck: report.unmanagedCheck.status, ...report.stats }),
  );
  return report;
}
