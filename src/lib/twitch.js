// Twitch's OAuth authorization code flow with PKCE works with a Public client
// on a static site. Get Users and Get Channel Emotes need no scopes.

const CLIENT_ID = import.meta.env.VITE_TWITCH_CLIENT_ID?.trim() || "";
export const twitchConfigured = Boolean(CLIENT_ID);
export const TWITCH_VALIDATION_INTERVAL_MS = 60 * 60 * 1000;

const HELIX = "https://api.twitch.tv/helix";
const OAUTH = "https://id.twitch.tv/oauth2";
const TOKEN_KEY = "twitch_token";
const PENDING_AUTH_KEY = "twitch_oauth_pending";
const REQUEST_TIMEOUT_MS = 12_000;
/** @type {Promise<boolean> | undefined} */
let callback;

// Error the UI can react to by offering a "Connect Twitch" button.
export class TwitchAuthError extends Error {
  constructor(message = "Connect your Twitch account to load emotes.") {
    super(message);
    this.name = "TwitchAuthError";
    this.needsAuth = true;
  }
}

const redirectUri = () => new URL(import.meta.env.BASE_URL, window.location.href).href;

/** @param {Uint8Array} bytes */
function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export async function beginTwitchAuth() {
  if (!twitchConfigured) throw new TwitchAuthError("Twitch integration isn't configured.");
  const state = base64Url(crypto.getRandomValues(new Uint8Array(16)));
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  sessionStorage.setItem(PENDING_AUTH_KEY, JSON.stringify({ state, verifier }));
  disconnectTwitch();
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: "",
    state,
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: "S256",
  });
  window.location.assign(`${OAUTH}/authorize?${params}`);
}

export function hasTwitchRedirect() {
  if (!twitchConfigured || typeof window === "undefined") return false;
  if (window.location.pathname !== new URL(redirectUri()).pathname) return false;
  const params = new URLSearchParams(window.location.search);
  return params.has("code") || params.has("error");
}

export async function captureTwitchRedirect() {
  if (callback) return callback;
  if (!hasTwitchRedirect()) return false;
  // React Strict Mode can start the callback twice before the token exchange ends.
  callback = exchangeTwitchCode().finally(() => {
    callback = undefined;
  });
  return callback;
}

async function exchangeTwitchCode() {
  const url = new URL(window.location.href);
  const params = new URLSearchParams(url.search);
  for (const key of ["code", "state", "scope", "error", "error_description"]) {
    url.searchParams.delete(key);
  }
  history.replaceState(history.state, "", url);

  const stored = sessionStorage.getItem(PENDING_AUTH_KEY);
  sessionStorage.removeItem(PENDING_AUTH_KEY);
  let pending;
  try {
    pending = JSON.parse(stored || "null");
  } catch {
    pending = null;
  }
  if (!pending?.state || !pending.verifier || pending.state !== params.get("state")) {
    throw new TwitchAuthError("Twitch sign-in couldn't be verified. Connect Twitch again.");
  }
  const code = params.get("code");
  if (params.has("error") || !code) {
    throw new TwitchAuthError("Twitch sign-in was canceled or unsuccessful. Try again.");
  }

  const res = await requestTwitch(`${OAUTH}/token`, {
    method: "POST",
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      code,
      code_verifier: pending.verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri(),
    }),
  });
  if (!res.ok) throw new TwitchAuthError("Twitch couldn't complete sign-in. Try connecting again.");
  const token = (await res.json())?.access_token;
  if (typeof token !== "string" || !token || !(await tokenIsValid(token))) {
    throw new TwitchAuthError("Twitch returned an invalid session. Connect Twitch again.");
  }
  sessionStorage.setItem(TOKEN_KEY, token);
  return true;
}

export function twitchToken() {
  return sessionStorage.getItem(TOKEN_KEY);
}
export function isTwitchConnected() {
  return Boolean(twitchToken());
}
export function disconnectTwitch() {
  sessionStorage.removeItem(TOKEN_KEY);
}

async function tokenIsValid(token) {
  const res = await requestTwitch(`${OAUTH}/validate`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) return false;
  if (!res.ok) throw new Error("Couldn't validate your Twitch session. Try again shortly.");
  const { client_id, expires_in } = (await res.json()) ?? {};
  return client_id === CLIENT_ID && Number.isFinite(expires_in) && expires_in > 0;
}

export async function validateTwitchSession() {
  if (!twitchConfigured) return false;
  const token = twitchToken();
  if (!token) return false;
  try {
    const valid = await tokenIsValid(token);
    if (twitchToken() !== token) return false;
    if (!valid) disconnectTwitch();
    return valid;
  } catch (error) {
    if (twitchToken() !== token) return false;
    throw error;
  }
}

export function emoteImageUrl(id, animated) {
  return `https://static-cdn.jtvnw.net/emoticons/v2/${id}/${animated ? "animated" : "static"}/dark/3.0`;
}

/**
 * @param {string} url
 * @param {RequestInit} [options]
 */
async function requestTwitch(url, { signal, ...options } = {}) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", onAbort);
  const timer = setTimeout(onAbort, REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error("Couldn't reach Twitch — check your connection or try again.", { cause: e });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * @param {string} path
 * @param {{ signal?: AbortSignal }} [options]
 */
async function helix(path, { signal } = {}) {
  const token = twitchToken();
  if (!token) throw new TwitchAuthError();
  const res = await requestTwitch(`${HELIX}${path}`, {
    headers: { "Client-Id": CLIENT_ID, Authorization: `Bearer ${token}` },
    signal,
  });
  if (res.status === 401) {
    if (twitchToken() === token) disconnectTwitch();
    throw new TwitchAuthError("Your Twitch session expired — reconnect to load emotes.");
  }
  if (res.status === 429) {
    const reset = res.headers.get("Ratelimit-Reset");
    throw new Error(`Twitch rate limit hit${reset ? " — try again shortly" : ""}.`);
  }
  if (!res.ok) throw new Error(`Twitch returned ${res.status}.`);
  return res.json();
}

// Emote-type + tier → showcase section. Animated emotes always go to the
// animated pool regardless of tier.
function sectionFor(e) {
  if (e.format?.includes("animated")) return "animated";
  if (e.emote_type === "bitstier") return "bits";
  if (e.emote_type === "follower") return "follower";
  return { 1000: "tier1", 2000: "tier2", 3000: "tier3" }[e.tier] ?? "tier1";
}

// Resolve a channel login to its current emotes via Helix.
/**
 * @param {string} login
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function fetchTwitchEmotes(login, { signal } = {}) {
  const clean = (login || "").trim().toLowerCase().replace(/^@/, "");
  if (!clean) throw new Error("Enter a channel name first.");

  const users = await helix(`/users?login=${encodeURIComponent(clean)}`, { signal });
  const user = users?.data?.[0];
  if (!user) throw new Error(`Channel "${clean}" not found.`);

  const body = await helix(`/chat/emotes?broadcaster_id=${user.id}`, { signal });
  const seen = new Set();
  const emotes = [];
  for (const e of body?.data ?? []) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const animated = e.format?.includes("animated") ?? false;
    emotes.push({
      name: e.name,
      animated,
      section: sectionFor(e),
      url: emoteImageUrl(e.id, animated),
    });
  }
  return { displayName: user.display_name || clean, emotes };
}
