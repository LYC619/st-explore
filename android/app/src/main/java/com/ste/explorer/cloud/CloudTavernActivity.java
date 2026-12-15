package com.ste.explorer.cloud;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.Menu;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Isolated full-screen companion Activity for cloud SillyTavern on Android.
 * Runs in its own WebView (no Capacitor bridge exposed to remote pages) and
 * accelerates static frontend assets with persistent disk caching.
 */
public final class CloudTavernActivity extends AppCompatActivity {

    public static final String EXTRA_CONNECTION_ID = "connectionId";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BASE_URL = "baseUrl";

    private static final int MENU_CLEAR_CACHE = 1;
    private static final int MENU_COLLAPSE_BAR = 2;
    private static final int MENU_RELOAD = 3;

    private StaticCachePolicy.SiteScope scope;
    private StaticCacheStore cacheStore;
    private final ExecutorService cacheWorker = Executors.newSingleThreadExecutor();
    private volatile boolean clearingCache;
    private StaticCacheInterceptor interceptor;
    private JSONObject credentials = new JSONObject();

    private WebView webView;
    private LinearLayout topBar;
    private TextView statusView;
    private TextView expandPill;
    private String userAgent = "";

    private final AtomicInteger hitCount = new AtomicInteger(0);
    private final AtomicInteger storedCount = new AtomicInteger(0);
    private final AtomicInteger failedCount = new AtomicInteger(0);

    private ValueCallback<Uri[]> fileUploadCallback;
    private ActivityResultLauncher<Intent> fileChooserLauncher;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        String connectionId = getIntent().getStringExtra(EXTRA_CONNECTION_ID);
        String title = getIntent().getStringExtra(EXTRA_TITLE);
        String baseUrl = getIntent().getStringExtra(EXTRA_BASE_URL);

        try {
            scope = StaticCachePolicy.parseBaseUrl(baseUrl);
        } catch (IllegalArgumentException e) {
            Toast.makeText(this, "云酒馆网址无效，请返回检查连接设置", Toast.LENGTH_LONG).show();
            finish();
            return;
        }

        File cacheRoot = new File(getFilesDir(), "cloud_tavern_cache");
        cacheStore = StaticCacheStore.shared(cacheRoot);
        interceptor = new StaticCacheInterceptor(cacheStore);

        if (connectionId != null && !connectionId.trim().isEmpty()) {
            try {
                CloudCredentialStore credStore = new CloudCredentialStore(this);
                credentials = credStore.loadCredentials(connectionId);
            } catch (IOException e) {
                credentials = new JSONObject();
                Toast.makeText(
                        this,
                        "读取本机加密凭据失败，如曾换机请返回重新编辑并保存该连接",
                        Toast.LENGTH_LONG
                ).show();
            }
        }

        fileChooserLauncher = registerForActivityResult(
                new ActivityResultContracts.StartActivityForResult(),
                result -> {
                    if (fileUploadCallback == null) return;
                    Uri[] uris = null;
                    if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
                        uris = WebChromeClient.FileChooserParams.parseResult(result.getResultCode(), result.getData());
                    }
                    fileUploadCallback.onReceiveValue(uris);
                    fileUploadCallback = null;
                }
        );

        buildLayout(title == null || title.trim().isEmpty() ? scope.host : title.trim());
        setupWebView();
        setupBackNavigation();

        java.util.Map<String, String> safeHeaders = StaticCacheInterceptor.filterSafeCustomHeaders(credentials);
        if (safeHeaders.isEmpty()) {
            webView.loadUrl(scope.normalizedBaseUrl);
        } else {
            webView.loadUrl(scope.normalizedBaseUrl, safeHeaders);
        }
    }

    private void buildLayout(String title) {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#161412"));

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        root.addView(column, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(Color.parseColor("#201D1A"));
        int padH = dp(8);
        topBar.setPadding(padH, dp(4), padH, dp(4));

        TextView backBtn = createBarButton("← 返回");
        backBtn.setOnClickListener(v -> finish());
        topBar.addView(backBtn);

        LinearLayout titleBox = new LinearLayout(this);
        titleBox.setOrientation(LinearLayout.VERTICAL);
        titleBox.setPadding(dp(8), 0, dp(8), 0);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        topBar.addView(titleBox, titleLp);

        TextView titleView = new TextView(this);
        titleView.setText(title);
        titleView.setTextColor(Color.parseColor("#F4EFE6"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        titleBox.addView(titleView);

        statusView = new TextView(this);
        statusView.setText("正在连接云酒馆…");
        statusView.setTextColor(Color.parseColor("#B5AA9C"));
        statusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        statusView.setSingleLine(true);
        statusView.setEllipsize(TextUtils.TruncateAt.END);
        titleBox.addView(statusView);

        TextView reloadBtn = createBarButton("刷新");
        reloadBtn.setOnClickListener(v -> reloadPage());
        topBar.addView(reloadBtn);

        TextView moreBtn = createBarButton("更多");
        moreBtn.setOnClickListener(this::showMoreMenu);
        topBar.addView(moreBtn);

        column.addView(topBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        webView = new WebView(this);
        column.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
        ));

        expandPill = new TextView(this);
        expandPill.setText("展开顶栏");
        expandPill.setTextColor(Color.parseColor("#F4EFE6"));
        expandPill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        expandPill.setBackgroundColor(Color.parseColor("#CC201D1A"));
        expandPill.setPadding(dp(12), dp(8), dp(12), dp(8));
        expandPill.setMinHeight(dp(44));
        expandPill.setGravity(Gravity.CENTER);
        expandPill.setVisibility(View.GONE);
        expandPill.setOnClickListener(v -> {
            topBar.setVisibility(View.VISIBLE);
            expandPill.setVisibility(View.GONE);
        });
        FrameLayout.LayoutParams pillLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP | Gravity.END
        );
        pillLp.setMargins(0, dp(8), dp(8), 0);
        root.addView(expandPill, pillLp);

        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.ime());
            topBar.setPadding(padH, bars.top + dp(4), padH, dp(4));
            FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) expandPill.getLayoutParams();
            lp.topMargin = bars.top + dp(8);
            expandPill.setLayoutParams(lp);
            column.setPadding(0, 0, 0, bars.bottom);
            return insets;
        });

        setContentView(root);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void setupWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        userAgent = settings.getUserAgentString();

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        StaticCacheInterceptor.Listener listener = new StaticCacheInterceptor.Listener() {
            @Override
            public void onCacheHit() {
                hitCount.incrementAndGet();
                updateStatusText();
            }

            @Override
            public void onCacheMissStored() {
                storedCount.incrementAndGet();
                updateStatusText();
            }

            @Override
            public void onFetchFailed() {
                failedCount.incrementAndGet();
                updateStatusText();
            }
        };

        webView.setWebViewClient(new WebViewClient() {
            @Nullable
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (clearingCache) return null;
                return interceptor.intercept(request, scope, userAgent, credentials, listener);
            }

            @Override
            public void onReceivedHttpAuthRequest(WebView view, HttpAuthHandler handler, String host, String realm) {
                String basicUser = credentials.optString("basicUsername", "").trim();
                String basicPass = credentials.optString("basicPassword", "");
                if (!basicUser.isEmpty() && !basicPass.isEmpty()
                        && host != null && scope.host.equalsIgnoreCase(host)) {
                    handler.proceed(basicUser, basicPass);
                } else {
                    super.onReceivedHttpAuthRequest(view, handler, host, realm);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (cacheWorker.isShutdown()) return;
                CookieManager cookies = CookieManager.getInstance();
                cacheWorker.execute(cookies::flush);
                flushCache();
                updateStatusText();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView webView,
                    ValueCallback<Uri[]> filePathCallback,
                    FileChooserParams fileChooserParams
            ) {
                if (fileUploadCallback != null) {
                    fileUploadCallback.onReceiveValue(null);
                }
                fileUploadCallback = filePathCallback;
                try {
                    fileChooserLauncher.launch(fileChooserParams.createIntent());
                    return true;
                } catch (Exception e) {
                    fileUploadCallback = null;
                    return false;
                }
            }
        });
    }

    private void setupBackNavigation() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    finish();
                }
            }
        });
    }

    private void reloadPage() {
        if (clearingCache || webView == null) return;
        hitCount.set(0);
        storedCount.set(0);
        failedCount.set(0);
        statusView.setText("正在重新加载…");
        webView.reload();
    }

    private void flushCache() {
        if (cacheStore != null && !cacheWorker.isShutdown()) cacheWorker.execute(cacheStore::flush);
    }

    private void clearCacheAndReload() {
        if (clearingCache || webView == null || cacheWorker.isShutdown()) return;
        clearingCache = true;
        webView.stopLoading();
        statusView.setText("正在清理本机界面缓存…");
        cacheWorker.execute(() -> {
            try {
                cacheStore.clearSite(scope.siteHash);
            } catch (IOException | RuntimeException failure) {
                runOnUiThread(() -> finishCacheClear(false));
                return;
            }
            runOnUiThread(() -> finishCacheClear(true));
        });
    }

    private void finishCacheClear(boolean cleared) {
        clearingCache = false;
        if (isFinishing() || isDestroyed() || webView == null) return;
        if (cleared) {
            Toast.makeText(this, "已清空本机界面缓存，正在重新拉取…", Toast.LENGTH_SHORT).show();
            reloadPage();
        } else {
            statusView.setText("缓存未清完，请点刷新或稍后再试");
            Toast.makeText(this, "没能清完界面缓存，请点刷新继续使用，稍后再试。", Toast.LENGTH_LONG).show();
        }
    }

    private void showMoreMenu(View anchor) {
        PopupMenu menu = new PopupMenu(this, anchor);
        menu.getMenu().add(Menu.NONE, MENU_COLLAPSE_BAR, 1, "收起顶栏（沉浸聊天）");
        menu.getMenu().add(Menu.NONE, MENU_RELOAD, 2, "刷新页面").setEnabled(!clearingCache);
        menu.getMenu().add(Menu.NONE, MENU_CLEAR_CACHE, 3, "清空本机界面缓存并重载").setEnabled(!clearingCache);
        menu.setOnMenuItemClickListener(item -> {
            int id = item.getItemId();
            if (id == MENU_COLLAPSE_BAR) {
                topBar.setVisibility(View.GONE);
                expandPill.setVisibility(View.VISIBLE);
                return true;
            }
            if (id == MENU_RELOAD) {
                reloadPage();
                return true;
            }
            if (id == MENU_CLEAR_CACHE) {
                clearCacheAndReload();
                return true;
            }
            return false;
        });
        menu.show();
    }

    private void updateStatusText() {
        final int hits = hitCount.get();
        final int stored = storedCount.get();
        final int failed = failedCount.get();
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed() || clearingCache || webView == null) return;
            String text;
            if (stored > 0 && hits == 0) {
                text = "首次存本机界面中 " + stored + " 项" + (failed > 0 ? "（" + failed + " 项重试中）" : "");
            } else if (hits > 0 && stored > 0) {
                text = "已命中缓存 " + hits + " 项 · 新存 " + stored + " 项";
            } else if (hits > 0) {
                text = "已命中本机缓存 " + hits + " 项";
            } else if (failed > 0) {
                text = "弱网重试中（" + failed + " 项未拉到，可点刷新补齐）";
            } else {
                text = "原版云酒馆已连接";
            }
            statusView.setText(text);
        });
    }

    private TextView createBarButton(String label) {
        TextView btn = new TextView(this);
        btn.setText(label);
        btn.setTextColor(Color.parseColor("#E6DCCF"));
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        btn.setGravity(Gravity.CENTER);
        btn.setMinWidth(dp(44));
        btn.setMinHeight(dp(44));
        btn.setPadding(dp(10), 0, dp(10), 0);
        return btn;
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                value,
                getResources().getDisplayMetrics()
        ));
    }

    @Override
    protected void onPause() {
        flushCache();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        flushCache();
        cacheWorker.shutdown();
        if (fileUploadCallback != null) {
            fileUploadCallback.onReceiveValue(null);
            fileUploadCallback = null;
        }
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
