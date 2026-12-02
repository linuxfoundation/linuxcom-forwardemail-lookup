import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { resetGoogleTokenCache } from "../src/google";
import { runGoogleAccountsSweep } from "../src/google-accounts";
import type { Env } from "../src/env";
import { TEAM, jsonRes, makeEnv, makeKeys, mockFetch, type Keys } from "./helpers";

const CERTS = `https://${TEAM}/cdn-cgi/access/certs`;
const TOKEN = "https://oauth2.googleapis.com/token";
const FE_LIST = "https://api.forwardemail.net/v1/domains/linux.com/aliases?";
const USERS_LIST = "https://admin.googleapis.com/admin/directory/v1/users?";
const GROUPS_LIST = "https://admin.googleapis.com/admin/directory/v1/groups?";
const SELF = "https://admin.googleapis.com/admin/directory/v1/users/readonly-admin%40example.org";
const INVITES = "https://cloudidentity.googleapis.com/v1/customers/C0abc123/userinvitations?";

let keys: Keys;
let env: Env;

beforeAll(async () => {
  keys = await makeKeys();
});
beforeEach(() => {
  env = makeEnv(keys);
  resetGoogleTokenCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const fe = (name: string, extra: Record<string, unknown> = {}) => ({ id: name, name, is_enabled: true, recipients: [`${name}@example.com`], ...extra });

const feList = (aliases: unknown[]) => () =>
  new Response(JSON.stringify(aliases), {
    headers: { "content-type": "application/json", "x-page-count": "1", "x-item-count": String(aliases.length) },
  });

/** Google list mock: pages chained with nextPageToken "p2", "p3", ... under `key`. */
const pages = (key: string, all: unknown[][]) => (req: Request) => {
  const token = new URL(req.url).searchParams.get("pageToken");
  const i = token ? Number(token.slice(1)) - 1 : 0;
  return jsonRes({ [key]: all[i] ?? [], ...(i + 1 < all.length ? { nextPageToken: `p${i + 2}` } : {}) });
};

const invite = (email: string, state = "NOT_YET_SENT") => ({
  name: `customers/C0abc123/userinvitations/${encodeURIComponent(email)}`,
  state,
  updateTime: "2026-11-20T00:00:00Z",
});

function routes(over: Record<string, (req: Request) => Response | Promise<Response>> = {}) {
  return mockFetch({
    [TOKEN]: () => jsonRes({ access_token: "tok", expires_in: 3600 }),
    [SELF]: () => jsonRes({ primaryEmail: "readonly-admin@example.org", customerId: "C0abc123" }),
    [FE_LIST]: feList([]),
    [USERS_LIST]: pages("users", [[]]),
    [GROUPS_LIST]: pages("groups", [[]]),
    [INVITES]: pages("userInvitations", [[]]),
    ...over,
  });
}

describe("runGoogleAccountsSweep", () => {
  it("finds every linux.com alias that has a Google account, of any kind", async () => {
    const calls = routes({
      [FE_LIST]: feList([fe("alice"), fe("bob"), fe("sam"), fe("team"), fe("devs"), fe("carol"), fe("dave"), fe("*")]),
      [USERS_LIST]: pages("users", [
        [
          { primaryEmail: "alice@linux.com", name: { fullName: "Alice A" } },
          { primaryEmail: "bob@linuxfoundation.org", name: { fullName: "Bob B" }, aliases: ["bob@linux.com"] },
          { primaryEmail: "sam@linux.com", name: { fullName: "Sam S" }, suspended: true },
        ],
      ]),
      [GROUPS_LIST]: pages("groups", [
        [
          { email: "team@linux.com", name: "Team" },
          { email: "developers@linuxfoundation.org", name: "Developers", aliases: ["devs@linux.com"] },
        ],
      ]),
      [INVITES]: pages("userInvitations", [[invite("carol@linux.com"), invite("zed@linux.com", "INVITED")]]),
    });

    const r = await runGoogleAccountsSweep(env);
    expect(r.rows.map((x) => [x.forwardEmailAlias, x.googleKind, x.googleAccount, x.googleStatus, x.receivesMail])).toEqual([
      ["alice@linux.com", "user", "alice@linux.com", null, "google-workspace"],
      ["bob@linux.com", "user-alias", "bob@linuxfoundation.org", null, "google-workspace"],
      ["carol@linux.com", "unmanaged", "carol@linux.com", "not invited", "forwardemail"],
      ["devs@linux.com", "group-alias", "developers@linuxfoundation.org", null, "google-workspace"],
      ["sam@linux.com", "user", "sam@linux.com", "suspended", "google-workspace"],
      ["team@linux.com", "group", "team@linux.com", null, "google-workspace"],
    ]);
    expect(r.stats).toMatchObject({
      forwardEmailAliases: 8,
      forwardEmailAliasesSkipped: 1,
      withGoogleAccount: 6,
      inWorkspace: 5,
      users: 2,
      userAliases: 1,
      groups: 1,
      groupAliases: 1,
      unmanaged: 1,
      unmanagedOnDomain: 2, // carol + zed (zed has no ForwardEmail alias)
    });
    expect(r.unmanagedCheck).toEqual({ status: "ok" });

    // All users, including suspended ones, are listed (no isSuspended filter).
    const q = new URL(calls.find((c) => c.url.startsWith(USERS_LIST))!.url).searchParams;
    expect(q.get("query")).toBeNull();
  });

  it("ignores accepted invitations: those accounts are managed now", async () => {
    routes({
      [FE_LIST]: feList([fe("joined"), fe("carol")]),
      [INVITES]: pages("userInvitations", [[invite("joined@linux.com", "ACCEPTED"), invite("carol@linux.com", "DECLINED")]]),
    });
    const r = await runGoogleAccountsSweep(env);
    expect(r.rows.map((x) => [x.forwardEmailAlias, x.googleStatus])).toEqual([["carol@linux.com", "invitation declined"]]);
    expect(r.stats).toMatchObject({ unmanaged: 1, unmanagedOnDomain: 1 });
  });

  it("exposes ForwardEmail's reported total so an incomplete alias list is visible", async () => {
    routes({
      [FE_LIST]: () =>
        new Response(JSON.stringify([fe("a"), fe("b")]), {
          headers: { "content-type": "application/json", "x-page-count": "1", "x-item-count": "5" },
        }),
    });
    const r = await runGoogleAccountsSweep(env);
    expect(r.stats).toMatchObject({ forwardEmailAliases: 2, forwardEmailReportedTotal: 5 });
  });

  it("prefers the Workspace owner when an address is also an unmanaged account", async () => {
    routes({
      [FE_LIST]: feList([fe("pat")]),
      [USERS_LIST]: pages("users", [[{ primaryEmail: "pat@linux.com", name: { fullName: "Pat P" } }]]),
      [INVITES]: pages("userInvitations", [[invite("pat@linux.com")]]),
    });
    const r = await runGoogleAccountsSweep(env);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ googleKind: "user", receivesMail: "google-workspace" });
  });

  it("matches case-insensitively and ignores other domains", async () => {
    routes({
      [FE_LIST]: feList([fe("Mixed"), fe("other")]),
      [USERS_LIST]: pages("users", [[{ primaryEmail: "MIXED@Linux.com" }, { primaryEmail: "other@linuxfoundation.org" }]]),
      [INVITES]: pages("userInvitations", [[invite("other@gmail.com"), invite("other@example.org")]]),
    });
    const r = await runGoogleAccountsSweep(env);
    expect(r.rows.map((x) => x.forwardEmailAlias)).toEqual(["Mixed@linux.com"]);
    expect(r.stats.unmanagedOnDomain).toBe(0);
  });

  it("follows pagination for groups and unmanaged accounts", async () => {
    const calls = routes({
      [FE_LIST]: feList([fe("g2"), fe("u3")]),
      [GROUPS_LIST]: pages("groups", [[{ email: "g1@linux.com" }], [{ email: "g2@linux.com" }]]),
      [INVITES]: pages("userInvitations", [[invite("u1@linux.com")], [invite("u2@linux.com")], [invite("u3@linux.com")]]),
    });
    const r = await runGoogleAccountsSweep(env);
    expect(r.rows.map((x) => x.googleKind)).toEqual(["group", "unmanaged"]);
    expect(r.stats.unmanagedOnDomain).toBe(3);
    expect(calls.filter((c) => c.url.startsWith(INVITES))).toHaveLength(3);
    expect(new URL(calls.find((c) => c.url.startsWith(INVITES))!.url).searchParams.get("pageSize")).toBe("200");
  });

  it("still reports Workspace matches when the unmanaged-account check is unavailable", async () => {
    routes({
      [TOKEN]: async (req) => {
        const a = new URLSearchParams(await req.text()).get("assertion") ?? "";
        return atob(a.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")).includes("cloud-identity")
          ? jsonRes({ error: "unauthorized_client" }, 401)
          : jsonRes({ access_token: "tok", expires_in: 3600 });
      },
      [FE_LIST]: feList([fe("alice")]),
      [USERS_LIST]: pages("users", [[{ primaryEmail: "alice@linux.com" }]]),
    });
    const r = await runGoogleAccountsSweep(env);
    expect(r.rows).toHaveLength(1);
    expect(r.unmanagedCheck).toEqual({ status: "unavailable", error: "Google token exchange failed (HTTP 401: unauthorized_client)" });
  });

  it("fails as a whole when a required listing fails", async () => {
    routes({ [GROUPS_LIST]: () => jsonRes({ error: { code: 403, message: "Not Authorized to access this resource/api", errors: [{ reason: "forbidden" }] } }, 403) });
    await expect(runGoogleAccountsSweep(env)).rejects.toThrow("Google Directory API returned HTTP 403: forbidden");
  });
});

describe("/api/sweep/google-accounts", () => {
  it("requires Access", async () => {
    routes({ [CERTS]: () => jsonRes(keys.accessJwks) });
    const res = await worker.fetch(new Request("https://lookup.example.org/api/sweep/google-accounts"), env);
    expect(res.status).toBe(401);
  });

  it("returns the report and logs counts only", async () => {
    const jwt = await keys.signAccess({ email: "staff@linuxfoundation.org" });
    routes({
      [CERTS]: () => jsonRes(keys.accessJwks),
      [FE_LIST]: feList([fe("carol")]),
      [INVITES]: pages("userInvitations", [[invite("carol@linux.com")]]),
    });
    const res = await worker.fetch(
      new Request("https://lookup.example.org/api/sweep/google-accounts", { headers: { "cf-access-jwt-assertion": jwt } }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.rows).toHaveLength(1);
    const audit = vi.mocked(console.log).mock.calls.map((c) => JSON.parse(String(c[0]))).find((e) => e.event === "google_accounts_sweep");
    expect(audit).toMatchObject({ actor: "staff@linuxfoundation.org", via: "web", unmanaged: 1, unmanagedCheck: "ok" });
    expect(JSON.stringify(audit)).not.toContain("carol");
  });

  it("returns 502 with the reason when a required listing fails", async () => {
    const jwt = await keys.signAccess({ email: "staff@linuxfoundation.org" });
    routes({ [CERTS]: () => jsonRes(keys.accessJwks), [FE_LIST]: () => jsonRes({}, 500) });
    const res = await worker.fetch(
      new Request("https://lookup.example.org/api/sweep/google-accounts", { headers: { "cf-access-jwt-assertion": jwt } }),
      env,
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "ForwardEmail API returned HTTP 500 listing aliases" });
  });
});
