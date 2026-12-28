import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../src/server/config.js";
import {
  buildFacebookAuthUrl,
  FACEBOOK_SCOPES,
  fetchFacebookPagesDetailed
} from "../src/server/providers/facebook.js";

function withFbTestConfig(fn: () => Promise<void> | void) {
  const prevFb = { ...config.facebook };
  const prevUrl = config.appUrl;
  const prevBiz = process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
  config.appUrl = "https://relay-studio.onrender.com";
  config.facebook.appId = "meta-app-123";
  config.facebook.appSecret = "meta-secret-xyz";
  config.facebook.graphVersion = "v26.0";
  process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT = "true";
  const restore = () => {
    config.facebook = prevFb;
    config.appUrl = prevUrl;
    if (prevBiz === undefined) delete process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
    else process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT = prevBiz;
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).finally === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test("FACEBOOK_SCOPES includes business_management and buildFacebookAuthUrl requests it only when opted in", () =>
  withFbTestConfig(() => {
    assert.ok(FACEBOOK_SCOPES.includes("pages_show_list"));
    assert.ok(FACEBOOK_SCOPES.includes("pages_read_engagement"));
    assert.ok(FACEBOOK_SCOPES.includes("pages_manage_posts"));
    assert.ok(FACEBOOK_SCOPES.includes("business_management"));
    const optedIn = new URL(buildFacebookAuthUrl("state-1"));
    assert.ok((optedIn.searchParams.get("scope") ?? "").split(",").includes("business_management"));

    delete process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
    const defaultUrl = new URL(buildFacebookAuthUrl("state-2"));
    assert.ok(!(defaultUrl.searchParams.get("scope") ?? "").split(",").includes("business_management"));
  }));

test("discovers portfolio-only Page via /me/businesses owned_pages when /me/accounts is empty", () =>
  withFbTestConfig(async () => {
    const { pages, diagnostics } = await fetchFacebookPagesDetailed("USER_TOK", async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/me/accounts")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (u.pathname.endsWith("/debug_token")) {
        return new Response(JSON.stringify({ data: { is_valid: true, granular_scopes: [] } }), {
          status: 200
        });
      }
      if (u.pathname.endsWith("/me/businesses")) {
        return new Response(JSON.stringify({ data: [{ id: "biz-1", name: "My Studio" }] }), {
          status: 200
        });
      }
      if (u.pathname.endsWith("/biz-1/owned_pages")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "pg-999",
                name: "Portfolio Page",
                access_token: "page-tok-999",
                category: "Video Creator",
                picture: { data: { url: "https://pic/999" } },
                tasks: ["MANAGE", "CREATE_CONTENT"]
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith("/biz-1/client_pages")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${u.toString()}`);
    });

    assert.equal(pages.length, 1);
    assert.equal(pages[0].id, "pg-999");
    assert.equal(pages[0].accessToken, "page-tok-999");
    assert.equal(pages[0].pictureUrl, "https://pic/999");
    assert.equal(diagnostics.accountsCount, 0);
    assert.equal(diagnostics.businessCount, 1);
    assert.equal(diagnostics.ownedPagesCount, 1);
    assert.equal(diagnostics.usableCount, 1);
  }));

test("discovers Page from debug_token target_ids, dedupes preferring token, and recovers missing token via direct node query", () =>
  withFbTestConfig(async () => {
    const { pages, diagnostics } = await fetchFacebookPagesDetailed("USER_TOK", async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/me/accounts")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "pg-shared", name: "Shared Page" }, // missing token here
              { id: "pg-recover", name: "Recover Me" }, // needs direct access_token fallback
              {
                id: "pg-analyze",
                name: "Analyze Only",
                access_token: "tok-analyze",
                tasks: ["ANALYZE"]
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith("/debug_token")) {
        return new Response(
          JSON.stringify({
            data: {
              is_valid: true,
              granular_scopes: [
                { scope: "pages_manage_posts", target_ids: ["pg-shared", "pg-direct"] }
              ]
            }
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith("/pg-shared") && u.searchParams.get("fields")?.includes("name")) {
        return new Response(
          JSON.stringify({
            id: "pg-shared",
            name: "Shared Page",
            access_token: "tok-shared-from-node",
            tasks: ["CREATE_CONTENT"]
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith("/pg-direct")) {
        return new Response(
          JSON.stringify({
            id: "pg-direct",
            name: "Direct Token Page",
            access_token: "tok-direct",
            category: "Media"
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith("/me/businesses")) {
        return new Response(JSON.stringify({ data: [{ id: "biz-1" }] }), { status: 200 });
      }
      if (u.pathname.endsWith("/biz-1/owned_pages")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "pg-shared", name: "Shared Page" }] // duplicate without token must NOT overwrite token
          }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith("/biz-1/client_pages")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (u.pathname.endsWith("/pg-recover") && u.searchParams.get("fields") === "access_token") {
        return new Response(JSON.stringify({ id: "pg-recover", access_token: "tok-recovered" }), {
          status: 200
        });
      }
      throw new Error(`Unexpected URL: ${u.toString()}`);
    });

    const byId = new Map(pages.map((p) => [p.id, p]));
    assert.equal(pages.length, 3);
    assert.equal(byId.get("pg-shared")?.accessToken, "tok-shared-from-node");
    assert.equal(byId.get("pg-direct")?.accessToken, "tok-direct");
    assert.equal(byId.get("pg-recover")?.accessToken, "tok-recovered");
    assert.equal(diagnostics.recoveredTokenCount, 1);
    assert.equal(diagnostics.droppedMissingTask, 1);
    assert.equal(diagnostics.droppedMissingToken, 0);
  }));

test("genuinely zero Pages returns empty list with uniqueDiscovered=0 and counts missing-token drops", () =>
  withFbTestConfig(async () => {
    const empty = await fetchFacebookPagesDetailed("USER_TOK", async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/debug_token")) {
        return new Response(JSON.stringify({ data: { is_valid: true, granular_scopes: [] } }), {
          status: 200
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    assert.equal(empty.pages.length, 0);
    assert.equal(empty.diagnostics.uniqueDiscovered, 0);

    const noToken = await fetchFacebookPagesDetailed("USER_TOK", async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/me/accounts")) {
        return new Response(JSON.stringify({ data: [{ id: "pg-1", name: "No Token Page" }] }), {
          status: 200
        });
      }
      if (u.pathname.endsWith("/debug_token")) {
        return new Response(JSON.stringify({ data: { is_valid: true, granular_scopes: [] } }), {
          status: 200
        });
      }
      if (u.pathname.endsWith("/pg-1")) {
        return new Response(JSON.stringify({ id: "pg-1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    assert.equal(noToken.pages.length, 0);
    assert.equal(noToken.diagnostics.uniqueDiscovered, 1);
    assert.equal(noToken.diagnostics.droppedMissingToken, 1);
  }));
