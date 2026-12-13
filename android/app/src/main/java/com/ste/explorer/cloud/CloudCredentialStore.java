package com.ste.explorer.cloud;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.security.GeneralSecurityException;

/**
 * Encrypted storage for Android cloud tavern connection records and credentials.
 * Uses Android Keystore backed EncryptedSharedPreferences and never logs secrets.
 */
public final class CloudCredentialStore {

    private static final String PREFS_NAME = "ste_cloud_tavern_secure_v1";
    private static final String KEY_CONNECTIONS = "connections_json";
    private static final String KEY_ACTIVE_ID = "active_id";
    private static final String PREFIX_CRED = "cred_";

    private final SharedPreferences prefs;

    public CloudCredentialStore(Context context) throws IOException {
        try {
            MasterKey masterKey = new MasterKey.Builder(context.getApplicationContext())
                    .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                    .build();
            this.prefs = EncryptedSharedPreferences.create(
                    context.getApplicationContext(),
                    PREFS_NAME,
                    masterKey,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            );
        } catch (GeneralSecurityException | IOException e) {
            throw new IOException("Unable to open encrypted cloud credential store", e);
        }
    }

    public JSONArray loadConnections() throws IOException {
        String raw = prefs.getString(KEY_CONNECTIONS, "[]");
        if (raw == null || raw.trim().isEmpty()) {
            return new JSONArray();
        }
        try {
            return new JSONArray(raw);
        } catch (JSONException e) {
            throw new IOException("Stored cloud connections data is corrupted", e);
        }
    }

    public String loadActiveId() {
        String id = prefs.getString(KEY_ACTIVE_ID, null);
        return (id == null || id.trim().isEmpty()) ? null : id.trim();
    }

    public void saveConnections(JSONArray connections, String activeId) throws IOException {
        SharedPreferences.Editor editor = prefs.edit();
        editor.putString(KEY_CONNECTIONS, connections == null ? "[]" : connections.toString());
        if (activeId == null || activeId.trim().isEmpty()) {
            editor.remove(KEY_ACTIVE_ID);
        } else {
            editor.putString(KEY_ACTIVE_ID, activeId.trim());
        }
        if (!editor.commit()) {
            throw new IOException("Failed to persist cloud connections");
        }
    }

    public JSONObject loadCredentials(String connectionId) throws IOException {
        if (connectionId == null || connectionId.trim().isEmpty()) {
            return new JSONObject();
        }
        String raw = prefs.getString(PREFIX_CRED + connectionId.trim(), null);
        if (raw == null || raw.trim().isEmpty()) {
            return new JSONObject();
        }
        try {
            return new JSONObject(raw);
        } catch (JSONException e) {
            throw new IOException("Stored cloud credentials data is corrupted", e);
        }
    }

    public void saveCredentials(String connectionId, JSONObject credentials) throws IOException {
        if (connectionId == null || connectionId.trim().isEmpty()) {
            throw new IOException("Missing connectionId");
        }
        SharedPreferences.Editor editor = prefs.edit();
        if (credentials == null || credentials.length() == 0) {
            editor.remove(PREFIX_CRED + connectionId.trim());
        } else {
            editor.putString(PREFIX_CRED + connectionId.trim(), credentials.toString());
        }
        if (!editor.commit()) {
            throw new IOException("Failed to persist cloud credentials");
        }
    }

    public void deleteCredentials(String connectionId) throws IOException {
        if (connectionId == null || connectionId.trim().isEmpty()) return;
        if (!prefs.edit().remove(PREFIX_CRED + connectionId.trim()).commit()) {
            throw new IOException("Failed to delete cloud credentials");
        }
    }
}
