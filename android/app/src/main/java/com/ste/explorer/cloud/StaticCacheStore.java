package com.ste.explorer.cloud;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.locks.ReentrantReadWriteLock;

/**
 * Persistent disk cache for cloud tavern static assets.
 * Uses an in-memory per-site index with throttled atomic index flushes,
 * lock-free atomic asset writes (.tmp -> .bin), and threshold-gated LRU eviction.
 */
public final class StaticCacheStore {

    public static final long DEFAULT_SITE_MAX_BYTES = 150L * 1024L * 1024L;
    public static final long DEFAULT_GLOBAL_MAX_BYTES = 300L * 1024L * 1024L;
    private static final String INDEX_FILE_NAME = "index.json";
    private static final long INDEX_FLUSH_INTERVAL_MS = 2_000L;
    private static final int INDEX_FLUSH_DIRTY_THRESHOLD = 12;

    public static final class CacheEntry {
        public final String url;
        public final String fileName;
        public final String mimeType;
        public final String etag;
        public final long size;
        public long lastUsedAt;
        public final boolean media;

        public CacheEntry(
                String url,
                String fileName,
                String mimeType,
                String etag,
                long size,
                long lastUsedAt,
                boolean media
        ) {
            this.url = url;
            this.fileName = fileName;
            this.mimeType = mimeType;
            this.etag = etag;
            this.size = size;
            this.lastUsedAt = lastUsedAt;
            this.media = media;
        }
    }

    public static final class CacheStats {
        public final int fileCount;
        public final long totalBytes;

        public CacheStats(int fileCount, long totalBytes) {
            this.fileCount = fileCount;
            this.totalBytes = totalBytes;
        }
    }

    private static final class SiteState {
        final Map<String, CacheEntry> entries;
        long totalBytes;
        int dirtyCount;
        long lastFlushAt;

        SiteState(Map<String, CacheEntry> entries) {
            this.entries = entries;
            long sum = 0L;
            for (CacheEntry e : entries.values()) sum += e.size;
            this.totalBytes = sum;
            this.dirtyCount = 0;
            this.lastFlushAt = System.currentTimeMillis();
        }
    }

    private final File rootDir;
    private final long siteMaxBytes;
    private final long globalMaxBytes;
    private final Object lock = new Object();
    private final ReentrantReadWriteLock clearBarrier = new ReentrantReadWriteLock(true);
    private final Map<String, Long> generations = new HashMap<>();
    private final Map<String, SiteState> loadedSites = new HashMap<>();
    private long estimatedGlobalBytes = -1L;
    private static StaticCacheStore sharedStore;

    static synchronized StaticCacheStore shared(File rootDir) {
        if (sharedStore == null || !sharedStore.rootDir.equals(rootDir)) {
            sharedStore = new StaticCacheStore(rootDir);
        }
        return sharedStore;
    }

    long generation(String siteHash) {
        synchronized (lock) {
            Long current = generations.get(siteHash);
            return current == null ? 0L : current;
        }
    }

    public StaticCacheStore(File rootDir) {
        this(rootDir, DEFAULT_SITE_MAX_BYTES, DEFAULT_GLOBAL_MAX_BYTES);
    }

    public StaticCacheStore(File rootDir, long siteMaxBytes, long globalMaxBytes) {
        this.rootDir = rootDir;
        this.siteMaxBytes = siteMaxBytes;
        this.globalMaxBytes = globalMaxBytes;
    }

    public CacheEntry get(String siteHash, String url) {
        synchronized (lock) {
            SiteState state = getOrLoadSiteLocked(siteHash);
            CacheEntry entry = state.entries.get(url);
            if (entry == null) return null;
            File siteDir = new File(rootDir, siteHash);
            File dataFile = new File(siteDir, entry.fileName);
            if (!dataFile.isFile() || dataFile.length() <= 0) {
                state.entries.remove(url);
                state.totalBytes = Math.max(0L, state.totalBytes - entry.size);
                state.dirtyCount++;
                maybeFlushSiteLocked(siteHash, state, false);
                return null;
            }
            entry.lastUsedAt = System.currentTimeMillis();
            state.dirtyCount++;
            maybeFlushSiteLocked(siteHash, state, false);
            return entry;
        }
    }

    public File getDataFile(String siteHash, CacheEntry entry) {
        return new File(new File(rootDir, siteHash), entry.fileName);
    }

    public CacheEntry put(
            String siteHash,
            String url,
            String mimeType,
            String etag,
            byte[] content,
            boolean media
    ) throws IOException {
        return putIfCurrent(siteHash, generation(siteHash), url, mimeType, etag, content, media);
    }

    CacheEntry putIfCurrent(String siteHash, long expectedGeneration, String url, String mimeType,
                            String etag, byte[] content, boolean media) throws IOException {
        clearBarrier.readLock().lock();
        try {
            if (generation(siteHash) != expectedGeneration) return null;
            return writeEntry(siteHash, url, mimeType, etag, content, media);
        } finally {
            clearBarrier.readLock().unlock();
        }
    }

    private CacheEntry writeEntry(String siteHash, String url, String mimeType, String etag,
                                  byte[] content, boolean media) throws IOException {
        if (content == null || content.length == 0) {
            throw new IOException("Refusing to cache empty asset");
        }
        File siteDir = new File(rootDir, siteHash);
        if (!siteDir.isDirectory() && !siteDir.mkdirs() && !siteDir.isDirectory()) {
            throw new IOException("Failed to create cache directory");
        }
        // Write asset file atomically outside the global lock so concurrent fetches do not serialize.
        String fileName = StaticCachePolicy.sha256Hex(url).substring(0, 32) + ".bin";
        File targetFile = new File(siteDir, fileName);
        writeAtomic(targetFile, content);

        synchronized (lock) {
            SiteState state = getOrLoadSiteLocked(siteHash);
            CacheEntry prev = state.entries.get(url);
            if (prev != null) {
                state.totalBytes = Math.max(0L, state.totalBytes - prev.size);
                if (estimatedGlobalBytes >= 0) {
                    estimatedGlobalBytes = Math.max(0L, estimatedGlobalBytes - prev.size);
                }
            }
            CacheEntry entry = new CacheEntry(
                    url,
                    fileName,
                    mimeType,
                    etag == null ? "" : etag,
                    content.length,
                    System.currentTimeMillis(),
                    media
            );
            state.entries.put(url, entry);
            state.totalBytes += entry.size;
            if (estimatedGlobalBytes >= 0) {
                estimatedGlobalBytes += entry.size;
            }
            state.dirtyCount++;

            boolean evicted = evictSiteIfNeededLocked(siteDir, state);
            maybeFlushSiteLocked(siteHash, state, evicted || state.entries.size() <= 2);

            if (estimatedGlobalBytes < 0 || estimatedGlobalBytes > globalMaxBytes) {
                evictGlobalIfNeededLocked(siteHash);
            }
            return entry;
        }
    }

    public void flush() {
        synchronized (lock) {
            for (Map.Entry<String, SiteState> item : loadedSites.entrySet()) {
                if (item.getValue().dirtyCount > 0) {
                    maybeFlushSiteLocked(item.getKey(), item.getValue(), true);
                }
            }
        }
    }

    public CacheStats getSiteStats(String siteHash) {
        synchronized (lock) {
            SiteState state = getOrLoadSiteLocked(siteHash);
            File siteDir = new File(rootDir, siteHash);
            if (!siteDir.isDirectory()) return new CacheStats(0, 0L);
            int count = 0;
            long bytes = 0L;
            for (CacheEntry entry : state.entries.values()) {
                File f = new File(siteDir, entry.fileName);
                if (f.isFile()) {
                    count++;
                    bytes += f.length();
                }
            }
            return new CacheStats(count, bytes);
        }
    }

    public void clearSite(String siteHash) throws IOException {
        clearBarrier.writeLock().lock();
        try {
            synchronized (lock) {
                generations.put(siteHash, generation(siteHash) + 1);
                SiteState removed = loadedSites.remove(siteHash);
                if (removed != null && estimatedGlobalBytes >= 0) {
                    estimatedGlobalBytes = Math.max(0L, estimatedGlobalBytes - removed.totalBytes);
                }
                File siteDir = new File(rootDir, siteHash);
                if (siteDir.exists()) deleteRecursively(siteDir);
            }
        } finally {
            clearBarrier.writeLock().unlock();
        }
    }

    private SiteState getOrLoadSiteLocked(String siteHash) {
        SiteState state = loadedSites.get(siteHash);
        if (state != null) return state;
        File siteDir = new File(rootDir, siteHash);
        state = new SiteState(readIndex(siteDir));
        loadedSites.put(siteHash, state);
        return state;
    }

    private void maybeFlushSiteLocked(String siteHash, SiteState state, boolean force) {
        long now = System.currentTimeMillis();
        if (!force && state.dirtyCount < INDEX_FLUSH_DIRTY_THRESHOLD
                && (now - state.lastFlushAt) < INDEX_FLUSH_INTERVAL_MS) {
            return;
        }
        File siteDir = new File(rootDir, siteHash);
        if (siteDir.isDirectory()) {
            writeIndexQuietly(siteDir, state.entries);
            state.dirtyCount = 0;
            state.lastFlushAt = now;
        }
    }

    private boolean evictSiteIfNeededLocked(File siteDir, SiteState state) {
        if (state.totalBytes <= siteMaxBytes) return false;
        List<CacheEntry> candidates = new ArrayList<>(state.entries.values());
        Collections.sort(candidates, evictionOrder());
        boolean evicted = false;
        for (CacheEntry candidate : candidates) {
            if (state.totalBytes <= siteMaxBytes) break;
            File f = new File(siteDir, candidate.fileName);
            //noinspection ResultOfMethodCallIgnored
            f.delete();
            state.entries.remove(candidate.url);
            state.totalBytes = Math.max(0L, state.totalBytes - candidate.size);
            if (estimatedGlobalBytes >= 0) {
                estimatedGlobalBytes = Math.max(0L, estimatedGlobalBytes - candidate.size);
            }
            evicted = true;
        }
        return evicted;
    }

    private void evictGlobalIfNeededLocked(String protectedSiteHash) {
        File[] siteDirs = rootDir.listFiles();
        if (siteDirs == null) {
            estimatedGlobalBytes = 0L;
            return;
        }
        long total = 0L;
        List<SiteRecord> records = new ArrayList<>();
        for (File dir : siteDirs) {
            if (!dir.isDirectory()) continue;
            SiteState state = getOrLoadSiteLocked(dir.getName());
            for (CacheEntry e : state.entries.values()) {
                total += e.size;
                records.add(new SiteRecord(dir, dir.getName(), dir.getName().equals(protectedSiteHash), e));
            }
        }
        estimatedGlobalBytes = total;
        if (total <= globalMaxBytes) return;

        Collections.sort(records, new Comparator<SiteRecord>() {
            @Override
            public int compare(SiteRecord a, SiteRecord b) {
                if (a.entry.media != b.entry.media) return a.entry.media ? -1 : 1;
                if (a.isProtectedSite != b.isProtectedSite) return a.isProtectedSite ? 1 : -1;
                return Long.compare(a.entry.lastUsedAt, b.entry.lastUsedAt);
            }
        });

        Map<String, SiteState> dirtySites = new HashMap<>();
        for (SiteRecord rec : records) {
            if (total <= globalMaxBytes) break;
            SiteState state = getOrLoadSiteLocked(rec.siteHash);
            File f = new File(rec.siteDir, rec.entry.fileName);
            //noinspection ResultOfMethodCallIgnored
            f.delete();
            state.entries.remove(rec.entry.url);
            state.totalBytes = Math.max(0L, state.totalBytes - rec.entry.size);
            total -= rec.entry.size;
            dirtySites.put(rec.siteHash, state);
        }
        estimatedGlobalBytes = total;
        for (Map.Entry<String, SiteState> dirty : dirtySites.entrySet()) {
            maybeFlushSiteLocked(dirty.getKey(), dirty.getValue(), true);
        }
    }

    private static Comparator<CacheEntry> evictionOrder() {
        return new Comparator<CacheEntry>() {
            @Override
            public int compare(CacheEntry a, CacheEntry b) {
                if (a.media != b.media) return a.media ? -1 : 1;
                return Long.compare(a.lastUsedAt, b.lastUsedAt);
            }
        };
    }

    private static Map<String, CacheEntry> readIndex(File siteDir) {
        Map<String, CacheEntry> result = new HashMap<>();
        File indexFile = new File(siteDir, INDEX_FILE_NAME);
        if (!indexFile.isFile()) return result;
        try {
            byte[] raw = readAllBytes(indexFile);
            JSONObject root = new JSONObject(new String(raw, StandardCharsets.UTF_8));
            Iterator<String> keys = root.keys();
            while (keys.hasNext()) {
                String url = keys.next();
                JSONObject obj = root.optJSONObject(url);
                if (obj == null) continue;
                String fileName = obj.optString("fileName", "");
                if (fileName.isEmpty()) continue;
                result.put(url, new CacheEntry(
                        url,
                        fileName,
                        obj.optString("mimeType", "application/octet-stream"),
                        obj.optString("etag", ""),
                        obj.optLong("size", 0L),
                        obj.optLong("lastUsedAt", 0L),
                        obj.optBoolean("media", false)
                ));
            }
        } catch (IOException | JSONException ignored) {
            // Corrupted index is rebuilt as assets are fetched again.
        }
        return result;
    }

    private static void writeIndexQuietly(File siteDir, Map<String, CacheEntry> index) {
        try {
            writeIndex(siteDir, index);
        } catch (IOException ignored) {
            // Non-fatal during opportunistic flush.
        }
    }

    private static void writeIndex(File siteDir, Map<String, CacheEntry> index) throws IOException {
        JSONObject root = new JSONObject();
        try {
            for (CacheEntry e : index.values()) {
                JSONObject obj = new JSONObject();
                obj.put("fileName", e.fileName);
                obj.put("mimeType", e.mimeType);
                obj.put("etag", e.etag);
                obj.put("size", e.size);
                obj.put("lastUsedAt", e.lastUsedAt);
                obj.put("media", e.media);
                root.put(e.url, obj);
            }
        } catch (JSONException e) {
            throw new IOException("Failed to serialize cache index", e);
        }
        File indexFile = new File(siteDir, INDEX_FILE_NAME);
        writeAtomic(indexFile, root.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static void writeAtomic(File target, byte[] data) throws IOException {
        File tmp = new File(target.getParentFile(), target.getName() + "." + Thread.currentThread().getId() + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(data);
        }
        if (target.exists() && !target.delete()) {
            // Fall through to renameTo which may replace on POSIX.
        }
        if (!tmp.renameTo(target)) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw new IOException("Failed to commit cache file atomically");
        }
    }

    private static byte[] readAllBytes(File file) throws IOException {
        try (FileInputStream fis = new FileInputStream(file);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = fis.read(buf)) >= 0) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private static void deleteRecursively(File file) throws IOException {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        if (file.exists() && !file.delete()) {
            throw new IOException("Failed to delete cache file: " + file.getName());
        }
    }

    private static final class SiteRecord {
        final File siteDir;
        final String siteHash;
        final boolean isProtectedSite;
        final CacheEntry entry;

        SiteRecord(File siteDir, String siteHash, boolean isProtectedSite, CacheEntry entry) {
            this.siteDir = siteDir;
            this.siteHash = siteHash;
            this.isProtectedSite = isProtectedSite;
            this.entry = entry;
        }
    }
}
