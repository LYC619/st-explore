package com.ste.explorer.cloud;

import android.util.Base64;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.internal.http2.StreamResetException;

/**
 * Intercepts cacheable static asset GET requests in CloudTavernActivity.
 * Serves hits from persistent disk storage; on misses fetches via OkHttp with
 * retries, HTTP/1.1 fallback, Cookie forwarding, no automatic redirects,
 * bounded body size (16 MB max), and strict anti-HTML-poisoning checks.
 */
public final class StaticCacheInterceptor {

    public interface Listener {
        void onCacheHit();
        void onCacheMissStored();
        void onFetchFailed();
    }

    public static final long MAX_CACHEABLE_ASSET_BYTES = 16L * 1024L * 1024L;
    private static final int MAX_ATTEMPTS = 3;
    private static final long[] RETRY_DELAYS_MS = new long[]{300L, 900L, 1800L};

    private final StaticCacheStore store;
    private final OkHttpClient primaryClient;
    private final OkHttpClient http1Client;

    public StaticCacheInterceptor(StaticCacheStore store) {
        this.store = store;
        this.primaryClient = new OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
                // Never follow redirects automatically so scoped credentials/headers
                // cannot leak to third-party login/OAuth domains.
                .followRedirects(false)
                .followSslRedirects(false)
                .build();
        this.http1Client = primaryClient.newBuilder()
                .protocols(Collections.singletonList(Protocol.HTTP_1_1))
                .build();
    }

    public WebResourceResponse intercept(
            WebResourceRequest request,
            StaticCachePolicy.SiteScope scope,
            String userAgent,
            JSONObject credentials,
            Listener listener
    ) {
        if (request == null || request.getUrl() == null || scope == null) return null;
        String url = request.getUrl().toString();
        String method = request.getMethod();
        if (!StaticCachePolicy.isCacheableStaticRequest(method, url, scope)) {
            return null;
        }

        Map<String, String> reqHeaders = request.getRequestHeaders();
        String corsOrigin = resolveAllowedCorsOrigin(reqHeaders, scope);

        long generation = store.generation(scope.siteHash);
        StaticCacheStore.CacheEntry cached = store.get(scope.siteHash, url);
        if (cached != null) {
            File file = store.getDataFile(scope.siteHash, cached);
            try {
                FileInputStream fis = new FileInputStream(file);
                if (listener != null) listener.onCacheHit();
                return buildResponse(cached.mimeType, "HIT", corsOrigin, fis);
            } catch (IOException ignored) {
                // Fall through to network fetch if file disappeared concurrently.
            }
        }

        return fetchAndCache(url, reqHeaders, scope, generation, corsOrigin, userAgent, credentials, listener);
    }

    private WebResourceResponse fetchAndCache(
            String url,
            Map<String, String> webViewHeaders,
            StaticCachePolicy.SiteScope scope,
            long generation,
            String corsOrigin,
            String userAgent,
            JSONObject credentials,
            Listener listener
    ) {
        boolean forceHttp1 = false;
        for (int attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            OkHttpClient client = forceHttp1 ? http1Client : primaryClient;
            Request okReq = buildOkHttpRequest(url, webViewHeaders, userAgent, credentials);
            try (Response resp = client.newCall(okReq).execute()) {
                int code = resp.code();
                // Any 3xx redirect or 4xx auth/challenge is handed back to WebView natively.
                if (code >= 300 && code < 500 && code != 429) {
                    return null;
                }

                String contentType = resp.header("Content-Type", "");
                ResponseBody body = resp.body();
                if (body == null) return null;

                long declaredLen = body.contentLength();
                if (declaredLen > MAX_CACHEABLE_ASSET_BYTES) {
                    // Oversized asset: let WebView stream it directly without OOM risk.
                    return null;
                }

                byte[] bytes = readBoundedBytes(body.byteStream(), MAX_CACHEABLE_ASSET_BYTES);
                if (bytes == null) {
                    // Exceeded 16 MB while reading: hand back to WebView.
                    return null;
                }

                if (StaticCachePolicy.isValidResponseForCache(url, code, contentType, bytes.length)) {
                    String mime = StaticCachePolicy.resolveMimeType(url, contentType);
                    String etag = resp.header("ETag", "");
                    boolean isMedia = StaticCachePolicy.isMediaAsset(url);
                    boolean stored = false;
                    try {
                        stored = store.putIfCurrent(scope.siteHash, generation, url, mime, etag, bytes, isMedia) != null;
                    } catch (IOException ignored) {
                        // Still serve the fetched bytes even if disk write fails.
                    }
                    if (stored && listener != null) listener.onCacheMissStored();
                    return buildResponse(mime, stored ? "MISS" : "BYPASS", corsOrigin, new ByteArrayInputStream(bytes));
                }

                if (code < 500 && code != 429) {
                    return null;
                }
            } catch (StreamResetException e) {
                forceHttp1 = true;
            } catch (IOException e) {
                String msg = e.getMessage();
                if (msg != null && (msg.contains("HTTP/2") || msg.contains("PROTOCOL_ERROR") || msg.contains("CANCEL"))) {
                    forceHttp1 = true;
                }
            }

            if (attempt + 1 < MAX_ATTEMPTS) {
                try {
                    Thread.sleep(RETRY_DELAYS_MS[attempt]);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }

        if (listener != null) listener.onFetchFailed();
        return null;
    }

    private Request buildOkHttpRequest(
            String url,
            Map<String, String> webViewHeaders,
            String userAgent,
            JSONObject credentials
    ) {
        Request.Builder builder = new Request.Builder().url(url).get();
        if (userAgent != null && !userAgent.isEmpty()) {
            builder.header("User-Agent", userAgent);
        }
        if (webViewHeaders != null) {
            String accept = webViewHeaders.get("Accept");
            if (accept != null && !accept.isEmpty()) {
                builder.header("Accept", accept);
            }
            String referer = webViewHeaders.get("Referer");
            if (referer != null && !referer.isEmpty()) {
                builder.header("Referer", referer);
            }
        }
        String cookies = CookieManager.getInstance().getCookie(url);
        if (cookies != null && !cookies.isEmpty()) {
            builder.header("Cookie", cookies);
        }
        applyScopedCredentials(builder, credentials);
        return builder.build();
    }

    public static Map<String, String> filterSafeCustomHeaders(JSONObject credentials) {
        Map<String, String> out = new HashMap<>();
        if (credentials == null) return out;
        boolean hasBasicAuth = hasBasicAuth(credentials);
        JSONArray headers = credentials.optJSONArray("customHeaders");
        if (headers == null) return out;
        for (int i = 0; i < headers.length(); i++) {
            JSONObject item = headers.optJSONObject(i);
            if (item == null) continue;
            String name = item.optString("name", "").trim();
            String value = item.optString("value", "").trim();
            if (StaticCachePolicy.isForbiddenCustomHeader(name, hasBasicAuth)) continue;
            if (value.isEmpty() || value.contains("\r") || value.contains("\n")) continue;
            out.put(name, value);
        }
        return out;
    }

    private static boolean hasBasicAuth(JSONObject credentials) {
        if (credentials == null) return false;
        String basicUser = credentials.optString("basicUsername", "").trim();
        String basicPass = credentials.optString("basicPassword", "");
        return !basicUser.isEmpty() && !basicPass.isEmpty();
    }

    private static void applyScopedCredentials(Request.Builder builder, JSONObject credentials) {
        if (credentials == null) return;
        String basicUser = credentials.optString("basicUsername", "").trim();
        String basicPass = credentials.optString("basicPassword", "");
        if (!basicUser.isEmpty() && !basicPass.isEmpty()) {
            String token = Base64.encodeToString(
                    (basicUser + ":" + basicPass).getBytes(StandardCharsets.UTF_8),
                    Base64.NO_WRAP
            );
            builder.header("Authorization", "Basic " + token);
        }
        for (Map.Entry<String, String> entry : filterSafeCustomHeaders(credentials).entrySet()) {
            builder.header(entry.getKey(), entry.getValue());
        }
    }

    private static String resolveAllowedCorsOrigin(
            Map<String, String> reqHeaders,
            StaticCachePolicy.SiteScope scope
    ) {
        if (reqHeaders == null || scope == null) return null;
        String origin = reqHeaders.get("Origin");
        if (origin == null) origin = reqHeaders.get("origin");
        if (origin != null && origin.equalsIgnoreCase(scope.origin)) {
            return scope.origin;
        }
        return null;
    }

    private static byte[] readBoundedBytes(InputStream in, long maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        long total = 0L;
        int n;
        while ((n = in.read(buf)) >= 0) {
            total += n;
            if (total > maxBytes) {
                return null;
            }
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private static WebResourceResponse buildResponse(
            String mimeType,
            String cacheState,
            String corsOrigin,
            InputStream stream
    ) {
        Map<String, String> headers = new HashMap<>();
        headers.put("X-STE-Cache", cacheState);
        headers.put("Cache-Control", "public, max-age=31536000");
        if (corsOrigin != null) {
            headers.put("Access-Control-Allow-Origin", corsOrigin);
            headers.put("Vary", "Origin");
        }
        String encoding = isTextMime(mimeType) ? "utf-8" : null;
        return new WebResourceResponse(mimeType, encoding, 200, "OK", headers, stream);
    }

    private static boolean isTextMime(String mime) {
        return mime != null && (mime.startsWith("text/")
                || mime.equals("application/javascript")
                || mime.equals("application/json")
                || mime.equals("image/svg+xml"));
    }
}
