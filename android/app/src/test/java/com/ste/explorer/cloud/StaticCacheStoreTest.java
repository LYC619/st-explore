package com.ste.explorer.cloud;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class StaticCacheStoreTest {

    @Rule
    public TemporaryFolder tempFolder = new TemporaryFolder();

    @Test
    public void putGetStatsAndClear_workAtomically() throws Exception {
        File root = tempFolder.newFolder("cache_root");
        StaticCacheStore store = new StaticCacheStore(root);
        String siteHash = "site_abc";
        String url = "https://tavern.example.com/script.js";
        byte[] payload = "console.log('ok');".getBytes(StandardCharsets.UTF_8);

        store.put(siteHash, url, "application/javascript", "\"etag1\"", payload, false);

        StaticCacheStore.CacheEntry entry = store.get(siteHash, url);
        assertNotNull(entry);
        assertEquals("application/javascript", entry.mimeType);
        assertEquals(payload.length, entry.size);
        assertTrue(store.getDataFile(siteHash, entry).isFile());

        StaticCacheStore.CacheStats stats = store.getSiteStats(siteHash);
        assertEquals(1, stats.fileCount);
        assertEquals(payload.length, stats.totalBytes);

        store.clearSite(siteHash);
        assertNull(store.get(siteHash, url));
        assertEquals(0, store.getSiteStats(siteHash).fileCount);
    }

    @Test
    public void clearDiscardsLateResponsesAcrossWindowsOnlyForClearedSite() throws Exception {
        File root = tempFolder.newFolder("cache_in_flight");
        StaticCacheStore window = StaticCacheStore.shared(root);
        String url = "https://tavern.example.com/main.js";
        long firstRequest = window.generation("first");
        long otherRequest = window.generation("other");
        window.put("first", url, "text/javascript", "", new byte[4], false);
        StaticCacheStore.shared(root).clearSite("first");
        assertNull(window.putIfCurrent("first", firstRequest, url, "text/javascript", "", new byte[8], false));
        assertNotNull(window.putIfCurrent("other", otherRequest, url, "text/javascript", "", new byte[8], false));
        window.flush();
        assertNull(new StaticCacheStore(root).get("first", url));
        window.put("first", url, "text/javascript", "", new byte[12], false);
        assertEquals(12L, window.getSiteStats("first").totalBytes);
    }

    @Test
    public void lruEviction_evictsMediaBeforeCoreScripts() throws Exception {
        File root = tempFolder.newFolder("cache_lru");
        // Site limit 100 bytes
        StaticCacheStore store = new StaticCacheStore(root, 100L, 200L);
        String siteHash = "site_lru";

        byte[] coreJs = new byte[45];
        byte[] mediaPng = new byte[45];
        byte[] coreCss = new byte[45];

        store.put(siteHash, "https://tavern.example.com/core.js", "application/javascript", "", coreJs, false);
        Thread.sleep(5);
        store.put(siteHash, "https://tavern.example.com/bg.png", "image/png", "", mediaPng, true);
        Thread.sleep(5);
        // Total would be 135 > 100, so media bg.png must be evicted while core.js & core.css stay.
        store.put(siteHash, "https://tavern.example.com/style.css", "text/css", "", coreCss, false);

        assertNull(store.get(siteHash, "https://tavern.example.com/bg.png"));
        assertNotNull(store.get(siteHash, "https://tavern.example.com/core.js"));
        assertNotNull(store.get(siteHash, "https://tavern.example.com/style.css"));
        assertEquals(90L, store.getSiteStats(siteHash).totalBytes);
    }

    @Test
    public void concurrentFirstPuts_createSiteDirWithoutRacing() throws Exception {
        File root = tempFolder.newFolder("cache_concurrent");
        StaticCacheStore store = new StaticCacheStore(root);
        String siteHash = "site_brand_new";
        int workers = 8;
        ExecutorService pool = Executors.newFixedThreadPool(workers);
        try {
            List<Callable<Void>> tasks = new ArrayList<>();
            for (int i = 0; i < workers; i++) {
                final int idx = i;
                tasks.add(() -> {
                    byte[] payload = ("console.log(" + idx + ");").getBytes(StandardCharsets.UTF_8);
                    store.put(siteHash, "https://tavern.example.com/scripts/m" + idx + ".js", "application/javascript", "", payload, false);
                    return null;
                });
            }
            List<Future<Void>> futures = pool.invokeAll(tasks);
            for (Future<Void> f : futures) {
                f.get();
            }
        } finally {
            pool.shutdownNow();
        }
        store.flush();
        assertEquals(workers, store.getSiteStats(siteHash).fileCount);
    }
}
