package com.ste.explorer.cloud;

import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Pure policy rules for Android cloud tavern static asset caching and scope isolation.
 * Kept free of Android framework dependencies so it can be thoroughly unit-tested on JVM.
 */
public final class StaticCachePolicy {

    private static final Set<String> CACHEABLE_EXTENSIONS = new HashSet<>(Arrays.asList(
            ".js", ".mjs", ".css",
            ".woff", ".woff2", ".ttf", ".otf",
            ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico",
            ".wasm"
    ));

    private static final Set<String> MEDIA_EXTENSIONS = new HashSet<>(Arrays.asList(
            ".png", ".jpg", ".jpeg", ".webp", ".ico", ".svg"
    ));

    private static final Set<String> FORBIDDEN_CUSTOM_HEADERS = new HashSet<>(Arrays.asList(
            "cookie",
            "cookie2",
            "host",
            "origin",
            "proxy-authorization",
            "content-length",
            "connection",
            "transfer-encoding"
    ));

    private StaticCachePolicy() {
    }

    public static final class SiteScope {
        public final String scheme;
        public final String host;
        public final int port;
        public final String basePath;
        public final String origin;
        public final String normalizedBaseUrl;
        public final String siteHash;

        public SiteScope(
                String scheme,
                String host,
                int port,
                String basePath,
                String origin,
                String normalizedBaseUrl,
                String siteHash
        ) {
            this.scheme = scheme;
            this.host = host;
            this.port = port;
            this.basePath = basePath;
            this.origin = origin;
            this.normalizedBaseUrl = normalizedBaseUrl;
            this.siteHash = siteHash;
        }
    }

    public static SiteScope parseBaseUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            throw new IllegalArgumentException("Cloud tavern URL cannot be empty");
        }
        String trimmed = rawUrl.trim();
        URI uri;
        try {
            uri = new URI(trimmed);
        } catch (URISyntaxException e) {
            throw new IllegalArgumentException("Invalid cloud tavern URL format");
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            throw new IllegalArgumentException("Only http:// and https:// URLs are supported");
        }
        if (uri.getRawUserInfo() != null && !uri.getRawUserInfo().isEmpty()) {
            throw new IllegalArgumentException("URL must not contain embedded credentials");
        }
        String host = uri.getHost();
        if (host == null || host.trim().isEmpty()) {
            throw new IllegalArgumentException("Cloud tavern URL is missing a host");
        }
        String normalizedHost = host.toLowerCase(Locale.ROOT);
        int port = effectivePort(scheme, uri.getPort());
        boolean isDefaultPort = ("http".equals(scheme) && port == 80) || ("https".equals(scheme) && port == 443);
        String origin = isDefaultPort
                ? (scheme + "://" + normalizedHost)
                : (scheme + "://" + normalizedHost + ":" + port);

        String rawPath = uri.getRawPath();
        String basePath = normalizeBasePath(rawPath);
        String normalizedBaseUrl = origin + basePath;
        String siteHash = sha256Hex(normalizedBaseUrl).substring(0, 24);
        return new SiteScope(scheme, normalizedHost, port, basePath, origin, normalizedBaseUrl, siteHash);
    }

    public static boolean isWithinScope(String requestUrl, SiteScope scope) {
        if (requestUrl == null || scope == null) return false;
        URI uri;
        try {
            uri = new URI(requestUrl.trim());
        } catch (URISyntaxException e) {
            return false;
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!scope.scheme.equals(scheme)) return false;
        String host = uri.getHost();
        if (host == null || !scope.host.equals(host.toLowerCase(Locale.ROOT))) return false;
        if (effectivePort(scheme, uri.getPort()) != scope.port) return false;

        if (scope.basePath.isEmpty()) return true;
        String path = uri.getRawPath();
        if (path == null) return false;
        return path.equals(scope.basePath) || path.startsWith(scope.basePath + "/");
    }

    public static boolean isCacheableStaticRequest(String method, String requestUrl, SiteScope scope) {
        if (method == null || !"GET".equalsIgnoreCase(method)) return false;
        if (!isWithinScope(requestUrl, scope)) return false;

        URI uri;
        try {
            uri = new URI(requestUrl.trim());
        } catch (URISyntaxException e) {
            return false;
        }
        String rawPath = uri.getRawPath();
        if (rawPath == null || rawPath.isEmpty()) return false;

        String relativePath = rawPath;
        if (!scope.basePath.isEmpty() && rawPath.startsWith(scope.basePath)) {
            relativePath = rawPath.substring(scope.basePath.length());
        }
        if (relativePath.isEmpty() || "/".equals(relativePath)) return false;

        String lower = relativePath.toLowerCase(Locale.ROOT);
        if ("/index.html".equals(lower)
                || "/login".equals(lower)
                || "/login.html".equals(lower)
                || "/csrf-token".equals(lower)
                || "/version".equals(lower)
                || lower.startsWith("/api/")
                || lower.equals("/api")
                || lower.startsWith("/cdn-cgi/")
                || lower.startsWith("/ws/")
                || lower.equals("/ws")
                || lower.startsWith("/socket.io/")
                || lower.startsWith("/characters/")
                || lower.startsWith("/user avatars/")
                || lower.startsWith("/user%20avatars/")
                || lower.startsWith("/thumbnails/")
                || lower.equals("/thumbnail")) {
            return false;
        }

        if (lower.startsWith("/locales/") && lower.endsWith(".json")) {
            return true;
        }

        String ext = extractExtension(lower);
        return ext != null && CACHEABLE_EXTENSIONS.contains(ext);
    }

    public static boolean isValidResponseForCache(
            String requestUrl,
            int statusCode,
            String contentType,
            long bodyLength
    ) {
        if (statusCode != 200 || bodyLength <= 0) return false;

        String mime = normalizeContentType(contentType);
        // Never cache HTML challenge pages, login redirects, or error pages as static assets.
        if (mime.equals("text/html") || mime.equals("application/xhtml+xml")) {
            return false;
        }

        String path = extractLowerPath(requestUrl);
        if (path == null) return false;
        String ext = extractExtension(path);
        if (ext == null) return false;

        if (".js".equals(ext) || ".mjs".equals(ext)) {
            return mime.isEmpty()
                    || mime.contains("javascript")
                    || mime.contains("ecmascript")
                    || mime.equals("application/octet-stream");
        }
        if (".css".equals(ext)) {
            return mime.isEmpty()
                    || mime.equals("text/css")
                    || mime.equals("application/octet-stream");
        }
        if (".json".equals(ext)) {
            return mime.isEmpty()
                    || mime.contains("json")
                    || mime.equals("application/octet-stream");
        }
        if (".wasm".equals(ext)) {
            return mime.isEmpty()
                    || mime.equals("application/wasm")
                    || mime.equals("application/octet-stream");
        }
        if (".svg".equals(ext)) {
            return mime.isEmpty()
                    || mime.equals("image/svg+xml")
                    || mime.equals("text/xml")
                    || mime.equals("application/xml")
                    || mime.equals("application/octet-stream");
        }
        if (".png".equals(ext) || ".jpg".equals(ext) || ".jpeg".equals(ext)
                || ".webp".equals(ext) || ".ico".equals(ext)) {
            return mime.isEmpty()
                    || mime.startsWith("image/")
                    || mime.equals("application/octet-stream");
        }
        if (".woff".equals(ext) || ".woff2".equals(ext) || ".ttf".equals(ext) || ".otf".equals(ext)) {
            return mime.isEmpty()
                    || mime.startsWith("font/")
                    || mime.startsWith("application/font")
                    || mime.equals("application/x-font-ttf")
                    || mime.equals("application/x-font-woff")
                    || mime.equals("application/vnd.ms-fontobject")
                    || mime.equals("application/octet-stream");
        }
        return false;
    }

    public static String resolveMimeType(String requestUrl, String serverContentType) {
        String path = extractLowerPath(requestUrl);
        String ext = path != null ? extractExtension(path) : null;
        if (ext != null) {
            switch (ext) {
                case ".js":
                case ".mjs":
                    return "application/javascript";
                case ".css":
                    return "text/css";
                case ".json":
                    return "application/json";
                case ".wasm":
                    return "application/wasm";
                case ".svg":
                    return "image/svg+xml";
                case ".png":
                    return "image/png";
                case ".jpg":
                case ".jpeg":
                    return "image/jpeg";
                case ".webp":
                    return "image/webp";
                case ".ico":
                    return "image/x-icon";
                case ".woff2":
                    return "font/woff2";
                case ".woff":
                    return "font/woff";
                case ".ttf":
                    return "font/ttf";
                case ".otf":
                    return "font/otf";
                default:
                    break;
            }
        }
        String normalized = normalizeContentType(serverContentType);
        return normalized.isEmpty() ? "application/octet-stream" : normalized;
    }

    public static boolean isMediaAsset(String requestUrl) {
        String path = extractLowerPath(requestUrl);
        String ext = path != null ? extractExtension(path) : null;
        return ext != null && MEDIA_EXTENSIONS.contains(ext);
    }

    public static boolean isForbiddenCustomHeader(String headerName) {
        return isForbiddenCustomHeader(headerName, false);
    }

    public static boolean isForbiddenCustomHeader(String headerName, boolean hasBasicAuth) {
        if (headerName == null) return true;
        String trimmed = headerName.trim();
        if (trimmed.isEmpty() || trimmed.contains("\r") || trimmed.contains("\n") || trimmed.contains(":")) {
            return true;
        }
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (hasBasicAuth && "authorization".equals(lower)) {
            return true;
        }
        return FORBIDDEN_CUSTOM_HEADERS.contains(lower);
    }

    public static String sha256Hex(String value) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(String.format(Locale.ROOT, "%02x", b));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 not available", e);
        }
    }

    private static int effectivePort(String scheme, int port) {
        if (port > 0) return port;
        return "https".equals(scheme) ? 443 : 80;
    }

    private static String normalizeBasePath(String rawPath) {
        if (rawPath == null || rawPath.isEmpty() || "/".equals(rawPath)) return "";
        String cleaned = rawPath;
        while (cleaned.endsWith("/") && cleaned.length() > 1) {
            cleaned = cleaned.substring(0, cleaned.length() - 1);
        }
        return "/".equals(cleaned) ? "" : cleaned;
    }

    private static String extractLowerPath(String requestUrl) {
        if (requestUrl == null) return null;
        try {
            URI uri = new URI(requestUrl.trim());
            String path = uri.getRawPath();
            return path == null ? null : path.toLowerCase(Locale.ROOT);
        } catch (URISyntaxException e) {
            return null;
        }
    }

    private static String extractExtension(String lowerPath) {
        int slash = lowerPath.lastIndexOf('/');
        int dot = lowerPath.lastIndexOf('.');
        if (dot <= slash || dot < 0) return null;
        return lowerPath.substring(dot);
    }

    private static String normalizeContentType(String contentType) {
        if (contentType == null) return "";
        String trimmed = contentType.trim().toLowerCase(Locale.ROOT);
        int semi = trimmed.indexOf(';');
        return (semi >= 0 ? trimmed.substring(0, semi) : trimmed).trim();
    }
}
