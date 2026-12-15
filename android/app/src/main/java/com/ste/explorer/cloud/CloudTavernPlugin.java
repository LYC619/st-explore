package com.ste.explorer.cloud;

import android.content.Intent;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;

/**
 * Capacitor plugin exposing Android cloud tavern companion window,
 * persistent static asset cache management, and encrypted credential storage.
 */
@CapacitorPlugin(name = "CloudTavern")
public final class CloudTavernPlugin extends Plugin {

    private StaticCacheStore getCacheStore() {
        return StaticCacheStore.shared(new File(getContext().getFilesDir(), "cloud_tavern_cache"));
    }

    private CloudCredentialStore getCredentialStore() throws IOException {
        return new CloudCredentialStore(getContext());
    }

    @PluginMethod
    public void openCompanion(PluginCall call) {
        String connectionId = call.getString("connectionId", "");
        String title = call.getString("title", "");
        String baseUrl = call.getString("baseUrl", "");
        try {
            StaticCachePolicy.SiteScope scope = StaticCachePolicy.parseBaseUrl(baseUrl);
            Intent intent = new Intent(getContext(), CloudTavernActivity.class);
            intent.putExtra(CloudTavernActivity.EXTRA_CONNECTION_ID, connectionId);
            intent.putExtra(CloudTavernActivity.EXTRA_TITLE, title);
            intent.putExtra(CloudTavernActivity.EXTRA_BASE_URL, scope.normalizedBaseUrl);
            getActivity().startActivity(intent);

            JSObject ret = new JSObject();
            ret.put("opened", true);
            ret.put("origin", scope.origin);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("打开云酒馆伴侣窗口失败：" + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void getCacheStats(PluginCall call) {
        String baseUrl = call.getString("baseUrl", "");
        try {
            StaticCachePolicy.SiteScope scope = StaticCachePolicy.parseBaseUrl(baseUrl);
            StaticCacheStore.CacheStats stats = getCacheStore().getSiteStats(scope.siteHash);
            JSObject ret = new JSObject();
            ret.put("fileCount", stats.fileCount);
            ret.put("totalBytes", stats.totalBytes);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取界面缓存状态失败：" + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void clearSiteCache(PluginCall call) {
        String baseUrl = call.getString("baseUrl", "");
        try {
            StaticCachePolicy.SiteScope scope = StaticCachePolicy.parseBaseUrl(baseUrl);
            getCacheStore().clearSite(scope.siteHash);
            JSObject ret = new JSObject();
            ret.put("cleared", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("清理界面缓存失败：" + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void loadConnections(PluginCall call) {
        try {
            CloudCredentialStore store = getCredentialStore();
            JSONArray connections = store.loadConnections();
            String activeId = store.loadActiveId();
            JSObject ret = new JSObject();
            ret.put("connections", JSArray.from(toObjectArray(connections)));
            ret.put("activeId", activeId);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取云酒馆连接列表失败：" + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void saveConnections(PluginCall call) {
        JSArray connections = call.getArray("connections");
        String activeId = call.getString("activeId", null);
        try {
            CloudCredentialStore store = getCredentialStore();
            store.saveConnections(connections != null ? connections : new JSONArray(), activeId);
            JSObject ret = new JSObject();
            ret.put("saved", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("保存云酒馆连接列表失败：" + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void saveCredentials(PluginCall call) {
        String connectionId = call.getString("connectionId", "");
        JSObject credentials = call.getObject("credentials", new JSObject());
        try {
            getCredentialStore().saveCredentials(connectionId, credentials);
            JSObject ret = new JSObject();
            ret.put("saved", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("保存云酒馆登录凭据失败：" + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void loadCredentials(PluginCall call) {
        String connectionId = call.getString("connectionId", "");
        try {
            JSONObject creds = getCredentialStore().loadCredentials(connectionId);
            JSObject ret = new JSObject();
            ret.put("credentials", JSObject.fromJSONObject(creds));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取云酒馆登录凭据失败：" + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void deleteCredentials(PluginCall call) {
        String connectionId = call.getString("connectionId", "");
        try {
            getCredentialStore().deleteCredentials(connectionId);
            JSObject ret = new JSObject();
            ret.put("deleted", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("删除云酒馆登录凭据失败：" + e.getMessage(), e);
        }
    }

    private static Object[] toObjectArray(JSONArray arr) throws JSONException {
        Object[] out = new Object[arr.length()];
        for (int i = 0; i < arr.length(); i++) {
            out[i] = arr.get(i);
        }
        return out;
    }
}
