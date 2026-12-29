// @vitest-environment jsdom
import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// twitch.js reads import.meta.env.VITE_TWITCH_CLIENT_ID at module load, so stub
// it before the first import and re-import fresh for each test file run.
vi.stubEnv("VITE_TWITCH_CLIENT_ID", "test_client_id");

const {
  TwitchAuthError,
  beginTwitchAuth,
  captureTwitchRedirect,
  disconnectTwitch,
  emoteImageUrl,
  fetchTwitchEmotes,
  hasTwitchRedirect,
  isTwitchConnected,
  twitchConfigured,
  twitchToken,
  validateTwitchSession,
} = await import("./twitch.js");

const BASE = `${window.location.origin}${import.meta.env.BASE_URL}`;
const OAUTH = "https://id.twitch.tv/oauth2";
const PENDING = "twitch_oauth_pending";

function setSearch(params) {
  history.replaceState(null, "", `${BASE}?${new URLSearchParams(params)}`);
}

function stageAuth() {
  sessionStorage.setItem(PENDING, JSON.stringify({ state: "started", verifier: "private-proof" }));
}

// Minimal fetch Response stand-in.
function res(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k] ?? null },
    json: async () => body,
  };
}

beforeEach(() => {
  sessionStorage.clear();
  history.replaceState(null, "", BASE);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("configuration gate", () => {
  it("reports configured when a client-id is present", () => {
    expect(twitchConfigured).toBe(true);
  });
});

describe("emoteImageUrl", () => {
  it("builds static and animated CDN URLs", () => {
    expect(emoteImageUrl("123", false)).toBe(
      "https://static-cdn.jtvnw.net/emoticons/v2/123/static/dark/3.0",
    );
    expect(emoteImageUrl("123", true)).toBe(
      "https://static-cdn.jtvnw.net/emoticons/v2/123/animated/dark/3.0",
    );
  });
});

describe("Twitch OAuth with PKCE", () => {
  it("starts an S256 authorization request and keeps the verifier in the current tab", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { origin: new URL(BASE).origin, assign } });
    vi.stubGlobal("crypto", webcrypto);
    sessionStorage.setItem("twitch_token", "old-session");
    await beginTwitchAuth();

    const url = new URL(assign.mock.calls[0][0]);
    const { state, verifier } = JSON.parse(sessionStorage.getItem(PENDING));
    expect(`${url.origin}${url.pathname}`).toBe(`${OAUTH}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "test_client_id",
      redirect_uri: BASE,
      response_type: "code",
      scope: "",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    expect(state).toMatch(/^[\w-]{22}$/);
    expect(verifier).toMatch(/^[\w-]{43}$/);
    expect(twitchToken()).toBeNull();
  });

  it("leaves ordinary query parameters alone", async () => {
    setSearch({ campaign: "example" });
    expect(hasTwitchRedirect()).toBe(false);
    await expect(captureTwitchRedirect()).resolves.toBe(false);
    expect(window.location.search).toBe("?campaign=example");
  });

  it("exchanges and validates a matching callback once before saving its token", async () => {
    stageAuth();
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(res(200, { access_token: "tok_ok", refresh_token: "ignored" }))
      .mockResolvedValueOnce(res(200, { client_id: "test_client_id", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchSpy);
    setSearch({ code: "authorized", state: "started", campaign: "example" });
    expect(hasTwitchRedirect()).toBe(true);

    const first = captureTwitchRedirect();
    const second = captureTwitchRedirect();
    expect(window.location.search).toBe("?campaign=example");
    expect(sessionStorage.getItem(PENDING)).toBeNull();
    expect(twitchToken()).toBeNull();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][0]).toBe(`${OAUTH}/token`);
    expect(fetchSpy.mock.calls[0][1].method).toBe("POST");
    expect(Object.fromEntries(fetchSpy.mock.calls[0][1].body)).toEqual({
      client_id: "test_client_id",
      redirect_uri: BASE,
      code: "authorized",
      code_verifier: "private-proof",
      grant_type: "authorization_code",
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      `${OAUTH}/validate`,
      expect.objectContaining({ headers: { Authorization: "Bearer tok_ok" } }),
    );
    expect(twitchToken()).toBe("tok_ok");
    expect(sessionStorage.length).toBe(1);
  });

  it.each([{ code: "unsolicited", state: "wrong" }, { code: "no-state" }])(
    "rejects a callback without a matching state ($code)",
    async (params) => {
      stageAuth();
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      setSearch(params);
      await expect(captureTwitchRedirect()).rejects.toBeInstanceOf(TwitchAuthError);
      expect(window.location.href).toBe(BASE);
      expect(sessionStorage.getItem(PENDING)).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(twitchToken()).toBeNull();
    },
  );

  it("reports authorization denial and removes OAuth parameters", async () => {
    stageAuth();
    setSearch({
      error: "access_denied",
      state: "started",
      error_description: "user denied access",
    });
    await expect(captureTwitchRedirect()).rejects.toThrow(/canceled/i);
    expect(window.location.href).toBe(BASE);
    expect(sessionStorage.getItem(PENDING)).toBeNull();
  });

  it("discards an invalid token and refuses to exchange a replayed callback", async () => {
    stageAuth();
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(res(200, { access_token: "wrong_app" }))
      .mockResolvedValueOnce(res(200, { client_id: "other_app", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchSpy);
    const params = { code: "authorized", state: "started" };
    setSearch(params);
    await expect(captureTwitchRedirect()).rejects.toThrow(/invalid session/i);
    expect(twitchToken()).toBeNull();

    setSearch(params);
    await expect(captureTwitchRedirect()).rejects.toThrow(/couldn't be verified/i);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe("validateTwitchSession", () => {
  it.each([res(401, {}), res(200, { client_id: "test_client_id", expires_in: 0 })])(
    "clears a revoked or expired session",
    async (response) => {
      sessionStorage.setItem("twitch_token", "expired");
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      await expect(validateTwitchSession()).resolves.toBe(false);
      expect(twitchToken()).toBeNull();
    },
  );

  it("reports a temporary validation failure without deleting the token", async () => {
    sessionStorage.setItem("twitch_token", "existing");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res(503, {})));
    await expect(validateTwitchSession()).rejects.toThrow(/couldn't validate/i);
    expect(twitchToken()).toBe("existing");
  });

  it.each([
    res(401, {}),
    res(503, {}),
    res(200, { client_id: "test_client_id", expires_in: 3600 }),
  ])("ignores a late result for a replaced token", async (response) => {
    sessionStorage.setItem("twitch_token", "before");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const validation = validateTwitchSession();
    sessionStorage.setItem("twitch_token", "after");
    await expect(validation).resolves.toBe(false);
    expect(twitchToken()).toBe("after");
  });
});

describe("disconnectTwitch", () => {
  it("drops the session token", () => {
    sessionStorage.setItem("twitch_token", "tok");
    expect(isTwitchConnected()).toBe(true);
    disconnectTwitch();
    expect(isTwitchConnected()).toBe(false);
  });
});

describe("fetchTwitchEmotes — auth + error mapping", () => {
  it("throws TwitchAuthError when not connected", async () => {
    await expect(fetchTwitchEmotes("someone")).rejects.toBeInstanceOf(TwitchAuthError);
  });

  it("rejects an empty channel name before any network call", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    sessionStorage.setItem("twitch_token", "tok");
    await expect(fetchTwitchEmotes("   ")).rejects.toThrow(/channel name/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("clears the token and asks for re-auth on 401", async () => {
    sessionStorage.setItem("twitch_token", "expired");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res(401, {})),
    );
    await expect(fetchTwitchEmotes("chan")).rejects.toBeInstanceOf(TwitchAuthError);
    expect(twitchToken()).toBeNull(); // must not keep a dead token
  });

  it("surfaces a rate limit on 429", async () => {
    sessionStorage.setItem("twitch_token", "tok");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res(429, {}, { "Ratelimit-Reset": "60" })),
    );
    await expect(fetchTwitchEmotes("chan")).rejects.toThrow(/rate limit/i);
  });

  it("reports an unknown channel", async () => {
    sessionStorage.setItem("twitch_token", "tok");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res(200, { data: [] })),
    );
    await expect(fetchTwitchEmotes("ghost")).rejects.toThrow(/not found/i);
  });

  it("maps a network failure to a friendly message", async () => {
    sessionStorage.setItem("twitch_token", "tok");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(fetchTwitchEmotes("chan")).rejects.toThrow(/couldn't reach twitch/i);
  });

  it("normalises the login (trims, lowercases, strips a leading @)", async () => {
    sessionStorage.setItem("twitch_token", "tok");
    const fetchSpy = vi.fn(async (url) =>
      String(url).includes("/users")
        ? res(200, { data: [{ id: "7", display_name: "MrDemonWolf" }] })
        : res(200, { data: [] }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    await fetchTwitchEmotes("  @MrDemonWolf  ");
    expect(String(fetchSpy.mock.calls[0][0])).toContain("login=mrdemonwolf");
  });

  it("sends the Client-Id and bearer token", async () => {
    sessionStorage.setItem("twitch_token", "tok_abc");
    const fetchSpy = vi.fn(async (url) =>
      String(url).includes("/users")
        ? res(200, { data: [{ id: "7", display_name: "X" }] })
        : res(200, { data: [] }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    await fetchTwitchEmotes("x");
    const headers = fetchSpy.mock.calls[0][1].headers;
    expect(headers["Client-Id"]).toBe("test_client_id");
    expect(headers.Authorization).toBe("Bearer tok_abc");
  });
});

describe("fetchTwitchEmotes — emote → slot routing", () => {
  function withEmotes(emotes) {
    sessionStorage.setItem("twitch_token", "tok");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) =>
        String(url).includes("/users")
          ? res(200, { data: [{ id: "7", display_name: "MrDemonWolf" }] })
          : res(200, { data: emotes }),
      ),
    );
  }

  it("routes subscription tiers to tier1/tier2/tier3", async () => {
    withEmotes([
      { id: "a", name: "A", emote_type: "subscriptions", tier: "1000", format: ["static"] },
      { id: "b", name: "B", emote_type: "subscriptions", tier: "2000", format: ["static"] },
      { id: "c", name: "C", emote_type: "subscriptions", tier: "3000", format: ["static"] },
    ]);
    const { emotes } = await fetchTwitchEmotes("x");
    expect(emotes.map((e) => e.section)).toEqual(["tier1", "tier2", "tier3"]);
  });

  it("routes ANY animated emote to the animated pool regardless of tier", async () => {
    withEmotes([
      { id: "a", name: "A", emote_type: "subscriptions", tier: "3000", format: ["animated"] },
    ]);
    const { emotes } = await fetchTwitchEmotes("x");
    expect(emotes[0].section).toBe("animated");
    expect(emotes[0].animated).toBe(true);
    expect(emotes[0].url).toContain("/animated/");
  });

  it("routes follower and bits emotes to their own sections", async () => {
    withEmotes([
      { id: "f", name: "F", emote_type: "follower", format: ["static"] },
      { id: "b", name: "B", emote_type: "bitstier", format: ["static"] },
    ]);
    const { emotes } = await fetchTwitchEmotes("x");
    expect(emotes.map((e) => e.section)).toEqual(["follower", "bits"]);
  });

  it("defaults an unknown tier to tier1", async () => {
    withEmotes([{ id: "a", name: "A", emote_type: "subscriptions", format: ["static"] }]);
    const { emotes } = await fetchTwitchEmotes("x");
    expect(emotes[0].section).toBe("tier1");
  });

  it("dedupes repeated emote ids", async () => {
    withEmotes([
      { id: "dup", name: "One", emote_type: "subscriptions", tier: "1000", format: ["static"] },
      { id: "dup", name: "Two", emote_type: "subscriptions", tier: "1000", format: ["static"] },
    ]);
    const { emotes } = await fetchTwitchEmotes("x");
    expect(emotes).toHaveLength(1);
  });

  it("returns the channel display name", async () => {
    withEmotes([]);
    const { displayName, emotes } = await fetchTwitchEmotes("x");
    expect(displayName).toBe("MrDemonWolf");
    expect(emotes).toEqual([]);
  });

  it("aborts in flight when the caller signals", async () => {
    sessionStorage.setItem("twitch_token", "tok");
    const ac = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url, opts) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      ),
    );
    const p = fetchTwitchEmotes("x", { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow();
  });
});
