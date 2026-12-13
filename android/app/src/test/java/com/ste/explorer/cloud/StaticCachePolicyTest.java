package com.ste.explorer.cloud;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class StaticCachePolicyTest {

    @Test
    public void parseBaseUrl_normalizesOriginAndBasePath() {
        StaticCachePolicy.SiteScope scope = StaticCachePolicy.parseBaseUrl("https://My-Tavern.example.com:443/st/");
        assertEquals("https", scope.scheme);
        assertEquals("my-tavern.example.com", scope.host);
        assertEquals(443, scope.port);
        assertEquals("/st", scope.basePath);
        assertEquals("https://my-tavern.example.com", scope.origin);
        assertEquals("https://my-tavern.example.com/st", scope.normalizedBaseUrl);
    }

    @Test(expected = IllegalArgumentException.class)
    public void parseBaseUrl_rejectsEmbeddedCredentials() {
        StaticCachePolicy.parseBaseUrl("https://user:pass@tavern.example.com/");
    }

    @Test(expected = IllegalArgumentException.class)
    public void parseBaseUrl_rejectsUnsupportedScheme() {
        StaticCachePolicy.parseBaseUrl("javascript:alert(1)");
    }

    @Test
    public void isWithinScope_enforcesOriginPortAndSubpath() {
        StaticCachePolicy.SiteScope scope = StaticCachePolicy.parseBaseUrl("https://tavern.example.com/st");
        assertTrue(StaticCachePolicy.isWithinScope("https://tavern.example.com/st/scripts/app.js", scope));
        assertFalse(StaticCachePolicy.isWithinScope("https://tavern.example.com/other/app.js", scope));
        assertFalse(StaticCachePolicy.isWithinScope("https://tavern.example.com:8443/st/scripts/app.js", scope));
        assertFalse(StaticCachePolicy.isWithinScope("https://evil.example.com/st/scripts/app.js", scope));
        assertFalse(StaticCachePolicy.isWithinScope("http://tavern.example.com/st/scripts/app.js", scope));
    }

    @Test
    public void isCacheableStaticRequest_matchesWhitelistAndBlocksDynamicPaths() {
        StaticCachePolicy.SiteScope scope = StaticCachePolicy.parseBaseUrl("https://tavern.example.com");

        assertTrue(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/script.js?v=1.13", scope));
        assertTrue(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/scripts/es.mjs", scope));
        assertTrue(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/style.css", scope));
        assertTrue(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/locales/zh-cn.json", scope));
        assertTrue(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/assets/font.woff2", scope));
        assertTrue(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/img/bg.webp", scope));

        // Blocked dynamic / auth / Cloudflare / non-GET requests
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("POST", "https://tavern.example.com/script.js", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/index.html", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/api/characters/all", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/csrf-token", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/version", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/login", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/cdn-cgi/challenge-platform/h/b/scripts/jsd/main.js", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/characters/alice.png", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://tavern.example.com/User%20Avatars/me.png", scope));
        assertFalse(StaticCachePolicy.isCacheableStaticRequest("GET", "https://other.example.com/script.js", scope));
    }

    @Test
    public void isForbiddenCustomHeader_blocksSensitiveHeaders() {
        assertTrue(StaticCachePolicy.isForbiddenCustomHeader("Cookie"));
        assertTrue(StaticCachePolicy.isForbiddenCustomHeader("Cookie2"));
        assertTrue(StaticCachePolicy.isForbiddenCustomHeader("host"));
        assertTrue(StaticCachePolicy.isForbiddenCustomHeader("Origin"));
        assertTrue(StaticCachePolicy.isForbiddenCustomHeader("Proxy-Authorization"));
        // Without Basic Auth, reverse-proxy Bearer Authorization is allowed; with Basic Auth it is blocked.
        assertFalse(StaticCachePolicy.isForbiddenCustomHeader("Authorization", false));
        assertTrue(StaticCachePolicy.isForbiddenCustomHeader("Authorization", true));
        assertFalse(StaticCachePolicy.isForbiddenCustomHeader("CF-Access-Client-Id"));
        assertFalse(StaticCachePolicy.isForbiddenCustomHeader("X-Custom-Token"));
    }

    @Test
    public void isValidResponseForCache_preventsHtmlPoisoning() {
        String jsUrl = "https://tavern.example.com/scripts/main.js";
        assertTrue(StaticCachePolicy.isValidResponseForCache(jsUrl, 200, "application/javascript; charset=utf-8", 1024));
        assertFalse(StaticCachePolicy.isValidResponseForCache(jsUrl, 200, "text/html; charset=utf-8", 4096));
        assertFalse(StaticCachePolicy.isValidResponseForCache(jsUrl, 502, "application/javascript", 100));
        assertFalse(StaticCachePolicy.isValidResponseForCache(jsUrl, 200, "application/javascript", 0));
    }

    @Test
    public void resolveMimeType_forcesJavascriptForModules() {
        assertEquals("application/javascript", StaticCachePolicy.resolveMimeType("https://tavern.example.com/a.mjs", "text/plain"));
        assertEquals("application/javascript", StaticCachePolicy.resolveMimeType("https://tavern.example.com/a.js?v=2", ""));
        assertEquals("text/css", StaticCachePolicy.resolveMimeType("https://tavern.example.com/a.css", "application/octet-stream"));
        assertEquals("application/wasm", StaticCachePolicy.resolveMimeType("https://tavern.example.com/a.wasm", ""));
    }
}
