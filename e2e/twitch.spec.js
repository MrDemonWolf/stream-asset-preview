import { createHash } from "node:crypto";

import { expect, test } from "@playwright/test";

test.use({ baseURL: "http://localhost:4175/stream-asset-preview/" });

const CLIENT_ID = "browser-test-client";
const TWITCH_ID = "https://id.twitch.tv/oauth2";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, client-id, content-type",
};

async function openTwitchImport(page) {
  await page.goto("./");
  await page.getByRole("radio", { name: /Build a showcase/i }).click();
  await page.getByRole("button", { name: /Connect Twitch to load emotes/i }).click();
}

test("Twitch sign-in returns to Showcase, imports emotes, and disconnects a revoked token", async ({
  page,
  baseURL,
}) => {
  let challenge;
  let validations = 0;
  let revoked = false;

  await page.clock.install();
  await page.route(`${TWITCH_ID}/authorize?**`, async (route) => {
    const auth = new URL(route.request().url()).searchParams;
    expect(auth.get("response_type")).toBe("code");
    expect(auth.get("code_challenge_method")).toBe("S256");
    expect(auth.get("client_id")).toBe(CLIENT_ID);
    expect(auth.get("redirect_uri")).toBe(baseURL);
    challenge = auth.get("code_challenge");
    const callback = new URL(baseURL);
    callback.searchParams.set("code", "test-code");
    callback.searchParams.set("state", auth.get("state"));
    await route.fulfill({ status: 302, headers: { location: callback.href } });
  });
  await page.route(`${TWITCH_ID}/token`, async (route) => {
    const form = new URLSearchParams(route.request().postData());
    expect(form.get("code")).toBe("test-code");
    expect(form.has("client_secret")).toBe(false);
    expect(createHash("sha256").update(form.get("code_verifier")).digest("base64url")).toBe(
      challenge,
    );
    await route.fulfill({ headers: CORS, json: { access_token: "test-token" } });
  });
  await page.route(`${TWITCH_ID}/validate`, async (route) => {
    validations++;
    await route.fulfill({
      status: revoked ? 401 : 200,
      headers: CORS,
      json: revoked ? {} : { client_id: CLIENT_ID, expires_in: 7200 },
    });
  });
  await page.route("https://api.twitch.tv/helix/**", async (route) => {
    expect(route.request().headers().authorization).toBe("Bearer test-token");
    const data = new URL(route.request().url()).pathname.endsWith("/users")
      ? [{ id: "1", display_name: "Demo Channel" }]
      : [
          {
            id: "1",
            name: "DemoEmote",
            emote_type: "subscriptions",
            tier: "1000",
            format: ["static"],
          },
        ];
    await route.fulfill({ headers: CORS, json: { data } });
  });
  await page.route("https://static-cdn.jtvnw.net/emoticons/**", (route) =>
    route.fulfill({ headers: CORS, path: "public/favicon-32x32.png" }),
  );

  await openTwitchImport(page);
  await expect(page.getByRole("radio", { name: /Build a showcase/i })).toBeChecked();
  await expect(page.getByRole("button", { name: /Disconnect Twitch/i })).toBeVisible();
  await expect(page).toHaveURL(baseURL);
  expect(validations).toBe(1);

  await page.getByRole("button", { name: "Load", exact: true }).click();
  await expect(page.getByText("Loaded 1 emote from Demo Channel.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Remove DemoEmote/i })).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export PNG" }).first().click();
  expect((await download).suggestedFilename()).toMatch(/-twitch-showcase\.png$/);

  revoked = true;
  await page.clock.fastForward("01:01:00");
  await expect(page.getByRole("button", { name: /Connect Twitch to load emotes/i })).toBeEnabled();
  expect(validations).toBe(2);
  await expect(page.getByRole("button", { name: /Remove DemoEmote/i })).toBeVisible();
});

test("denying Twitch sign-in returns to Showcase with a retry", async ({ page, baseURL }) => {
  await page.route(`${TWITCH_ID}/authorize?**`, (route) => {
    const callback = new URL(baseURL);
    callback.searchParams.set("error", "access_denied");
    callback.searchParams.set("state", new URL(route.request().url()).searchParams.get("state"));
    return route.fulfill({ status: 302, headers: { location: callback.href } });
  });

  await openTwitchImport(page);
  await expect(page.getByRole("radio", { name: /Build a showcase/i })).toBeChecked();
  await expect(page.getByRole("alert")).toContainText(/twitch/i);
  await expect(page.getByRole("button", { name: /Connect Twitch to load emotes/i })).toBeEnabled();
  await expect(page).toHaveURL(baseURL);
});
