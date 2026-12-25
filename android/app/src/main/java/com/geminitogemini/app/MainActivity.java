package com.geminitogemini.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.text.InputType;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {

    private static final String PREFS_NAME = "gemini_app_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String ACTION_CHANGE_SERVER = "com.geminitogemini.app.ACTION_CHANGE_SERVER";
    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_AUDIO_PERMISSION = 1002;
    private static final int REQ_EXPORT_SAF = 1003;
    private static final long MAX_SHARE_FILE_BYTES = 20L * 1024L * 1024L;
    private static final long MAX_SHARE_TOTAL_BYTES = 25L * 1024L * 1024L;
    private static final int MAX_SHARE_FILES = 10;
    private static final int MAX_SHARE_QUEUE_ITEMS = 10;
    private static final long MAX_SHARE_QUEUE_TOTAL_BYTES = 32L * 1024L * 1024L;
    private static final long MAX_DOWNLOAD_BYTES = 25L * 1024L * 1024L;
    private Uri pendingCameraUri = null;

    private static final class QueuedShare {
        final String shareId;
        final String payloadJson;
        final long byteSize;

        QueuedShare(String shareId, String payloadJson, long byteSize) {
            this.shareId = shareId;
            this.payloadJson = payloadJson;
            this.byteSize = byteSize;
        }
    }

    private static final class PendingSafExport {
        final String requestId;
        final String fileName;
        final String mimeType;
        final byte[] bytes;

        PendingSafExport(String requestId, String fileName, String mimeType, byte[] bytes) {
            this.requestId = requestId;
            this.fileName = fileName;
            this.mimeType = mimeType;
            this.bytes = bytes;
        }
    }

    private FrameLayout rootLayout;
    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout setupContainer;
    private LinearLayout errorContainer;
    private EditText urlInput;
    private TextView errorDetailText;

    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingWebPermission;
    private final Object shareQueueLock = new Object();
    private final ArrayDeque<QueuedShare> pendingShareQueue = new ArrayDeque<>();
    private long pendingShareQueueBytes = 0L;
    private PendingSafExport activeSafExport = null;
    private volatile boolean pageLoaded = false;
    // Set by the JS onLogout bridge: the next committed page (post-logout
    // #/login or post-login #/chat) must have its back stack cleared once
    // it finishes loading, because clearHistory() only drops entries
    // before the current committed page.
    private volatile boolean clearHistoryOnNextPageFinished = false;

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.WHITE);
        setContentView(rootLayout);

        buildWebView();
        buildProgressBar();
        buildSetupView();
        buildErrorView();

        Intent intent = getIntent();
        if (intent != null && ACTION_CHANGE_SERVER.equals(intent.getAction())) {
            showSetupView(getSavedServerUrl());
            return;
        }

        handleShareIntentIfAny(intent);

        String savedUrl = getSavedServerUrl();
        if (savedUrl.isEmpty()) {
            showSetupView("");
        } else {
            loadServerUrl(savedUrl);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && ACTION_CHANGE_SERVER.equals(intent.getAction())) {
            showSetupView(getSavedServerUrl());
            return;
        }
        handleShareIntentIfAny(intent);
        String savedUrl = getSavedServerUrl();
        if (!savedUrl.isEmpty() && webView.getVisibility() != View.VISIBLE) {
            loadServerUrl(savedUrl);
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        ioExecutor.shutdownNow();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        // Dismiss SPA overlays (menus, lightbox, dialogs) before history.
        if (webView != null && webView.getVisibility() == View.VISIBLE) {
            webView.evaluateJavascript(
                "(function(){var el=document.querySelector('[data-overlay-id]');"
                    + "if(el){document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));"
                    + "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return 'overlay';}"
                    + "return '';})()",
                value -> {
                    if (value == null || !value.contains("overlay")) {
                        runOnUiThread(() -> {
                            if (webView != null && webView.canGoBack()) {
                                webView.goBack();
                            } else {
                                MainActivity.super.onBackPressed();
                            }
                        });
                    }
                });
            return;
        }
        if (setupContainer.getVisibility() == View.VISIBLE && !getSavedServerUrl().isEmpty()) {
            setupContainer.setVisibility(View.GONE);
            webView.setVisibility(View.VISIBLE);
            return;
        }
        if (webView != null && webView.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void buildWebView() {
        webView = new WebView(this);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(Color.WHITE);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new AndroidShareBridge(), "GeminiAndroidBridge");
        webView.addJavascriptInterface(new AndroidDownloadBridge(), "__geminiAndroidDownload");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : "";
                if (!scheme.equals("http") && !scheme.equals("https")) {
                    if (scheme.equals("mailto")
                            || scheme.equals("tel")
                            || scheme.equals("sms")
                            || scheme.equals("geo")
                            || scheme.equals("market")
                            || scheme.equals("weixin")
                            || scheme.equals("mqqapi")) {
                        try {
                            startActivity(new Intent(Intent.ACTION_VIEW, uri));
                        } catch (Exception ignored) {
                        }
                    }
                    return true;
                }
                String saved = getSavedServerUrl();
                if (!saved.isEmpty()) {
                    try {
                        Uri base = Uri.parse(saved);
                        if (base.getHost() != null && !base.getHost().equalsIgnoreCase(uri.getHost())) {
                            startActivity(new Intent(Intent.ACTION_VIEW, uri));
                            return true;
                        }
                    } catch (Exception ignored) {
                    }
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageLoaded = true;
                progressBar.setVisibility(View.GONE);
                if (clearHistoryOnNextPageFinished) {
                    clearHistoryOnNextPageFinished = false;
                    view.clearHistory();
                }
                dispatchPendingShareToWeb();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame()) {
                    String msg = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && error != null && error.getDescription() != null)
                            ? error.getDescription().toString()
                            : "无法连接到服务器";
                    showErrorView(msg);
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(newProgress);
                }
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                if (params != null && params.getAcceptTypes() != null && params.getAcceptTypes().length > 0) {
                    List<String> mimes = new ArrayList<>();
                    for (String t : params.getAcceptTypes()) {
                        if (t != null && !t.trim().isEmpty()) {
                            mimes.add(t.trim());
                        }
                    }
                    if (!mimes.isEmpty()) {
                        intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
                    }
                }
                Intent chooser = Intent.createChooser(intent, "选择文件");
                // capture="environment" (Take a photo) must offer the camera.
                if (params != null && params.isCaptureEnabled()) {
                    try {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Images.Media.DISPLAY_NAME,
                            "gemini-photo-" + System.currentTimeMillis() + ".jpg");
                        values.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                        pendingCameraUri = getContentResolver().insert(
                            MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                        Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                        if (pendingCameraUri != null) {
                            camera.putExtra(MediaStore.EXTRA_OUTPUT, pendingCameraUri);
                            camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                                | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        }
                        chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{camera});
                    } catch (Exception ignored) {
                        pendingCameraUri = null;
                    }
                }
                try {
                    startActivityForResult(chooser, REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    Toast.makeText(MainActivity.this, "无法打开系统文件选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (request == null) return;
                String[] resources = request.getResources();
                boolean wantsAudio = false;
                for (String r : resources) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) {
                        wantsAudio = true;
                    }
                }
                if (wantsAudio && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    pendingWebPermission = request;
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_AUDIO_PERMISSION);
                } else {
                    request.grant(resources);
                }
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            try {
                String safeMime = (mimetype != null && !mimetype.trim().isEmpty())
                        ? mimetype.trim()
                        : "application/octet-stream";
                String fileName = sanitizeDownloadFileName(
                        URLUtil.guessFileName(url, contentDisposition, safeMime),
                        safeMime
                );
                if (url != null && url.startsWith("data:")) {
                    handleDataUrlDownload(url, fileName, safeMime);
                    return;
                }
                if (url != null && url.startsWith("blob:")) {
                    handleBlobUrlDownload(url, fileName, safeMime);
                    return;
                }
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null) {
                    req.addRequestHeader("Cookie", cookie);
                }
                if (userAgent != null) {
                    req.addRequestHeader("User-Agent", userAgent);
                }
                req.setTitle(fileName);
                req.setDescription("正在下载 Gemini 文件");
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(req);
                    Toast.makeText(this, "开始下载：" + fileName, Toast.LENGTH_SHORT).show();
                }
            } catch (Exception e) {
                Toast.makeText(this, "下载失败：" + e.getMessage(), Toast.LENGTH_SHORT).show();
            }
        });

        rootLayout.addView(webView);
    }

    private void buildProgressBar() {
        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3));
        lp.gravity = Gravity.TOP;
        progressBar.setLayoutParams(lp);
        progressBar.setMax(100);
        progressBar.setVisibility(View.GONE);
        rootLayout.addView(progressBar);
    }

    private void buildSetupView() {
        setupContainer = new LinearLayout(this);
        setupContainer.setOrientation(LinearLayout.VERTICAL);
        setupContainer.setGravity(Gravity.CENTER);
        setupContainer.setPadding(dp(28), dp(28), dp(28), dp(28));
        setupContainer.setBackgroundColor(Color.WHITE);
        setupContainer.setVisibility(View.GONE);

        TextView title = new TextView(this);
        title.setText("GTG · 连接你的服务");
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        title.setTextColor(Color.parseColor("#1F1F1F"));
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(Gravity.CENTER);
        setupContainer.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("输入你自托管部署的 Gemini-to-Gemini 地址（支持内网 IP 或公网 HTTPS 域名）。\n移动端采用纯净网页套壳模式，可在微信、相册等应用中直接分享图片或文件到 GTG。");
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        subtitle.setTextColor(Color.parseColor("#5F6368"));
        subtitle.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(12);
        subLp.bottomMargin = dp(24);
        subtitle.setLayoutParams(subLp);
        setupContainer.addView(subtitle);

        urlInput = new EditText(this);
        urlInput.setHint("例如：https://gemini.example.com");
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setSingleLine(true);
        urlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        urlInput.setTextColor(Color.parseColor("#1F1F1F"));
        urlInput.setHintTextColor(Color.parseColor("#9AA0A6"));
        urlInput.setPadding(dp(16), dp(14), dp(16), dp(14));
        GradientDrawable inputBg = new GradientDrawable();
        inputBg.setColor(Color.parseColor("#F4F6F8"));
        inputBg.setCornerRadius(dp(16));
        inputBg.setStroke(dp(1), Color.parseColor("#DADCE0"));
        urlInput.setBackground(inputBg);
        LinearLayout.LayoutParams inputLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        inputLp.bottomMargin = dp(18);
        urlInput.setLayoutParams(inputLp);
        setupContainer.addView(urlInput);

        Button saveBtn = new Button(this);
        saveBtn.setText("连接并进入 GTG");
        saveBtn.setAllCaps(false);
        saveBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        saveBtn.setTextColor(Color.WHITE);
        GradientDrawable btnBg = new GradientDrawable();
        btnBg.setColor(Color.parseColor("#1F1F1F"));
        btnBg.setCornerRadius(dp(24));
        saveBtn.setBackground(btnBg);
        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48));
        saveBtn.setLayoutParams(btnLp);
        saveBtn.setOnClickListener(v -> {
            String normalized = normalizeServerUrl(urlInput.getText().toString());
            if (normalized.isEmpty()) {
                Toast.makeText(this, "请输入有效的 http:// 或 https:// 地址", Toast.LENGTH_SHORT).show();
                return;
            }
            saveServerUrl(normalized);
            loadServerUrl(normalized);
        });
        setupContainer.addView(saveBtn);

        TextView tip = new TextView(this);
        tip.setText("提示：后续可长按桌面 GTG 图标点击「切换服务器地址」随时更改。");
        tip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        tip.setTextColor(Color.parseColor("#80868B"));
        tip.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams tipLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tipLp.topMargin = dp(16);
        tip.setLayoutParams(tipLp);
        setupContainer.addView(tip);

        rootLayout.addView(setupContainer);
    }

    private void buildErrorView() {
        errorContainer = new LinearLayout(this);
        errorContainer.setOrientation(LinearLayout.VERTICAL);
        errorContainer.setGravity(Gravity.CENTER);
        errorContainer.setPadding(dp(28), dp(28), dp(28), dp(28));
        errorContainer.setBackgroundColor(Color.WHITE);
        errorContainer.setVisibility(View.GONE);

        TextView title = new TextView(this);
        title.setText("无法连接服务器");
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        title.setTextColor(Color.parseColor("#1F1F1F"));
        title.setTypeface(Typeface.DEFAULT_BOLD);
        errorContainer.addView(title);

        errorDetailText = new TextView(this);
        errorDetailText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        errorDetailText.setTextColor(Color.parseColor("#5F6368"));
        errorDetailText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        dlp.topMargin = dp(10);
        dlp.bottomMargin = dp(20);
        errorDetailText.setLayoutParams(dlp);
        errorContainer.addView(errorDetailText);

        Button retryBtn = new Button(this);
        retryBtn.setText("重新加载");
        retryBtn.setAllCaps(false);
        retryBtn.setTextColor(Color.WHITE);
        GradientDrawable rbg = new GradientDrawable();
        rbg.setColor(Color.parseColor("#1F1F1F"));
        rbg.setCornerRadius(dp(24));
        retryBtn.setBackground(rbg);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46));
        rlp.bottomMargin = dp(12);
        retryBtn.setLayoutParams(rlp);
        retryBtn.setOnClickListener(v -> {
            String saved = getSavedServerUrl();
            if (!saved.isEmpty()) loadServerUrl(saved);
        });
        errorContainer.addView(retryBtn);

        Button switchBtn = new Button(this);
        switchBtn.setText("切换服务器地址");
        switchBtn.setAllCaps(false);
        switchBtn.setTextColor(Color.parseColor("#1F1F1F"));
        GradientDrawable sbg = new GradientDrawable();
        sbg.setColor(Color.parseColor("#F1F3F4"));
        sbg.setCornerRadius(dp(24));
        switchBtn.setBackground(sbg);
        switchBtn.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46)));
        switchBtn.setOnClickListener(v -> showSetupView(getSavedServerUrl()));
        errorContainer.addView(switchBtn);

        rootLayout.addView(errorContainer);
    }

    private void showSetupView(String prefill) {
        if (prefill != null && !prefill.isEmpty()) {
            urlInput.setText(prefill);
            urlInput.setSelection(prefill.length());
        }
        errorContainer.setVisibility(View.GONE);
        webView.setVisibility(View.GONE);
        setupContainer.setVisibility(View.VISIBLE);
    }

    private void showErrorView(String detail) {
        progressBar.setVisibility(View.GONE);
        errorDetailText.setText(detail != null ? detail : "请检查网络或服务器地址");
        setupContainer.setVisibility(View.GONE);
        webView.setVisibility(View.GONE);
        errorContainer.setVisibility(View.VISIBLE);
    }

    private void loadServerUrl(String url) {
        setupContainer.setVisibility(View.GONE);
        errorContainer.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        pageLoaded = false;
        webView.loadUrl(url);
    }

    private String getSavedServerUrl() {
        SharedPreferences sp = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        return sp.getString(KEY_SERVER_URL, "").trim();
    }

    private void saveServerUrl(String url) {
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putString(KEY_SERVER_URL, url)
                .apply();
    }

    private String normalizeServerUrl(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.isEmpty()) return "";
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = "https://" + s;
        }
        try {
            Uri uri = Uri.parse(s);
            if (uri.getHost() == null || uri.getHost().trim().isEmpty()) {
                return "";
            }
            return s;
        } catch (Exception e) {
            return "";
        }
    }

    private void handleShareIntentIfAny(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (action == null) return;
        boolean isSend = Intent.ACTION_SEND.equals(action);
        boolean isSendMulti = Intent.ACTION_SEND_MULTIPLE.equals(action);
        boolean isView = Intent.ACTION_VIEW.equals(action);
        if (!isSend && !isSendMulti && !isView) return;

        final String sharedText = intent.getStringExtra(Intent.EXTRA_TEXT);
        final List<Uri> uris = new ArrayList<>();

        if (isView) {
            Uri data = intent.getData();
            if (data != null) uris.add(data);
        } else if (isSend) {
            Uri stream = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (stream != null) uris.add(stream);
        } else if (isSendMulti) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }

        if (uris.isEmpty() && intent.getClipData() != null) {
            ClipData cd = intent.getClipData();
            for (int i = 0; i < cd.getItemCount(); i++) {
                Uri u = cd.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        }

        if (uris.isEmpty() && (sharedText == null || sharedText.trim().isEmpty())) {
            return;
        }

        final String fallbackMime = intent.getType() != null ? intent.getType() : "application/octet-stream";

        ioExecutor.execute(() -> {
            try {
                JSONObject payload = new JSONObject();
                boolean hasText = sharedText != null && !sharedText.trim().isEmpty();
                if (hasText) {
                    payload.put("text", sharedText.trim());
                }
                JSONArray filesArr = new JSONArray();
                long remainingBatchBytes = MAX_SHARE_TOTAL_BYTES;
                boolean hitFileCountCap = uris.size() > MAX_SHARE_FILES;
                boolean hitBatchSizeCap = false;
                int skippedOversizedCount = 0;
                int limit = Math.min(uris.size(), MAX_SHARE_FILES);

                for (int i = 0; i < limit; i++) {
                    Uri uri = uris.get(i);
                    long declaredSize = queryFileSize(uri);
                    if (declaredSize > MAX_SHARE_FILE_BYTES) {
                        skippedOversizedCount++;
                        continue;
                    }
                    if (declaredSize > 0 && declaredSize > remainingBatchBytes) {
                        hitBatchSizeCap = true;
                        break;
                    }
                    long[] bytesReadOut = new long[]{0L};
                    long maxAllowedForItem = Math.min(MAX_SHARE_FILE_BYTES, remainingBatchBytes);
                    JSONObject item = readUriAsFileJson(uri, fallbackMime, i + 1, maxAllowedForItem, bytesReadOut);
                    if (item != null) {
                        filesArr.put(item);
                        remainingBatchBytes = Math.max(0L, remainingBatchBytes - bytesReadOut[0]);
                    } else if (bytesReadOut[0] > maxAllowedForItem) {
                        if (bytesReadOut[0] > MAX_SHARE_FILE_BYTES) {
                            skippedOversizedCount++;
                        } else {
                            hitBatchSizeCap = true;
                            break;
                        }
                    }
                }

                if (hitFileCountCap) {
                    runOnUiThread(() -> Toast.makeText(
                            this,
                            "一次最多分享 " + MAX_SHARE_FILES + " 个文件，超出部分已跳过",
                            Toast.LENGTH_SHORT
                    ).show());
                }
                if (skippedOversizedCount > 0) {
                    final int skipped = skippedOversizedCount;
                    runOnUiThread(() -> Toast.makeText(
                            this,
                            "已跳过 " + skipped + " 个超过 20MB 的文件",
                            Toast.LENGTH_SHORT
                    ).show());
                }
                if (hitBatchSizeCap) {
                    runOnUiThread(() -> Toast.makeText(
                            this,
                            "单次批量分享总大小不能超过 25MB，超出部分已跳过",
                            Toast.LENGTH_SHORT
                    ).show());
                }
                if (filesArr.length() == 0 && !hasText) {
                    return;
                }

                String shareId = UUID.randomUUID().toString();
                payload.put("shareId", shareId);
                payload.put("files", filesArr);
                String serialized = payload.toString();
                long payloadBytes = serialized.getBytes("UTF-8").length;

                boolean queuedOk = enqueuePendingShare(shareId, serialized, payloadBytes);
                if (!queuedOk) {
                    runOnUiThread(() -> Toast.makeText(
                            this,
                            "待导入分享队列已满（上限 10 条 / 32MB），请先进入对话完成导入后再分享",
                            Toast.LENGTH_LONG
                    ).show());
                    return;
                }
                runOnUiThread(() -> {
                    if (getSavedServerUrl().isEmpty()) {
                        Toast.makeText(this, "请先填写服务器地址，保存后将自动按序导入分享内容", Toast.LENGTH_LONG).show();
                    } else if (pageLoaded) {
                        dispatchPendingShareToWeb();
                    }
                });
            } catch (Exception e) {
                runOnUiThread(() ->
                        Toast.makeText(this, "读取分享文件失败：" + e.getMessage(), Toast.LENGTH_SHORT).show());
            }
        });
    }

    private long queryFileSize(Uri uri) {
        if (uri == null) return -1L;
        Cursor cursor = null;
        try {
            cursor = getContentResolver().query(uri, new String[]{OpenableColumns.SIZE}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (idx >= 0 && !cursor.isNull(idx)) {
                    return cursor.getLong(idx);
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) cursor.close();
        }
        return -1L;
    }

    private JSONObject readUriAsFileJson(
            Uri uri,
            String fallbackMime,
            int index,
            long maxAllowedBytes,
            long[] bytesReadOut
    ) {
        if (uri == null || maxAllowedBytes <= 0L) return null;
        try {
            String mime = getContentResolver().getType(uri);
            if (mime == null || mime.trim().isEmpty() || mime.equals("*/*")) {
                mime = (fallbackMime != null && !fallbackMime.equals("*/*"))
                        ? fallbackMime
                        : "application/octet-stream";
            }
            String displayName = queryDisplayName(uri);
            if (displayName == null || displayName.trim().isEmpty()) {
                String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
                if (ext == null || ext.isEmpty()) ext = mime.startsWith("image/") ? "jpg" : "bin";
                displayName = "shared_" + index + "." + ext;
            }
            if (mime.equals("application/octet-stream") && displayName.contains(".")) {
                String ext = displayName.substring(displayName.lastIndexOf('.') + 1).toLowerCase();
                String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (guessed != null && !guessed.isEmpty()) mime = guessed;
            }

            try (InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) return null;
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                long total = 0;
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > maxAllowedBytes) {
                        if (bytesReadOut != null && bytesReadOut.length > 0) {
                            bytesReadOut[0] = total;
                        }
                        return null;
                    }
                    bos.write(buf, 0, n);
                }
                if (bytesReadOut != null && bytesReadOut.length > 0) {
                    bytesReadOut[0] = total;
                }
                String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                JSONObject obj = new JSONObject();
                obj.put("name", displayName);
                obj.put("mimeType", mime);
                obj.put("base64", b64);
                return obj;
            }
        } catch (Exception e) {
            return null;
        }
    }

    private String queryDisplayName(Uri uri) {
        Cursor cursor = null;
        try {
            cursor = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) return cursor.getString(idx);
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) cursor.close();
        }
        String last = uri.getLastPathSegment();
        return last != null ? last : "";
    }

    private boolean enqueuePendingShare(String shareId, String payloadJson, long payloadBytes) {
        synchronized (shareQueueLock) {
            if (payloadBytes > MAX_SHARE_QUEUE_TOTAL_BYTES) {
                return false;
            }
            if (pendingShareQueue.size() >= MAX_SHARE_QUEUE_ITEMS) {
                return false;
            }
            if (pendingShareQueueBytes + payloadBytes > MAX_SHARE_QUEUE_TOTAL_BYTES) {
                return false;
            }
            pendingShareQueue.addLast(new QueuedShare(shareId, payloadJson, payloadBytes));
            pendingShareQueueBytes += payloadBytes;
            return true;
        }
    }

    private boolean hasPendingShares() {
        synchronized (shareQueueLock) {
            return !pendingShareQueue.isEmpty();
        }
    }

    private void dispatchPendingShareToWeb() {
        if (!hasPendingShares() || webView == null) return;
        // Group3-#11: Peek head item WITHOUT removing until web confirms receipt via ackPendingShare(shareId)!
        final String js =
                "(function(){" +
                "  try {" +
                "    var br = window.GeminiAndroidBridge;" +
                "    if (!br) return;" +
                "    var raw = typeof br.peekPendingShare === 'function' ? br.peekPendingShare() : '';" +
                "    if (!raw) return;" +
                "    var payload = JSON.parse(raw);" +
                "    if (typeof window.__geminiReceiveNativeShare === 'function') {" +
                "      window.__geminiReceiveNativeShare(payload);" +
                "    } else {" +
                "      window.__geminiPendingNativeShares = window.__geminiPendingNativeShares || [];" +
                "      var exists = window.__geminiPendingNativeShares.some(function(x){ return x && x.shareId && x.shareId === payload.shareId; });" +
                "      if (!exists) window.__geminiPendingNativeShares.push(payload);" +
                "    }" +
                "  } catch (e) {}" +
                "})();";
        webView.evaluateJavascript(js, null);
    }

    private String sanitizeDownloadFileName(String rawName, String mimeType) {
        String name = rawName != null ? rawName.trim() : "";
        name = name.replace("\\", "_").replace("/", "_").replace("..", "_");
        name = name.replaceAll("[\\r\\n\\t\\x00-\\x1F:*?\"<>|]", "_").trim();
        if (name.isEmpty() || name.equals(".") || name.equals("downloadfile.bin")) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
            if (ext == null || ext.isEmpty()) {
                if (mimeType != null && mimeType.contains("csv")) ext = "csv";
                else if (mimeType != null && mimeType.contains("markdown")) ext = "md";
                else if (mimeType != null && mimeType.contains("html")) ext = "html";
                else if (mimeType != null && mimeType.contains("json")) ext = "json";
                else if (mimeType != null && mimeType.startsWith("text/")) ext = "txt";
                else ext = "bin";
            }
            name = "gemini-export-" + System.currentTimeMillis() + "." + ext;
        }
        return name;
    }

    private void handleDataUrlDownload(String dataUrl, String fileName, String fallbackMime) {
        int commaIdx = dataUrl.indexOf(',');
        if (commaIdx <= 5) {
            Toast.makeText(this, "无法解析导出文件内容", Toast.LENGTH_SHORT).show();
            return;
        }
        String header = dataUrl.substring(5, commaIdx);
        String body = dataUrl.substring(commaIdx + 1);
        String mime = fallbackMime;
        int semiIdx = header.indexOf(';');
        if (semiIdx > 0) {
            mime = header.substring(0, semiIdx).trim();
        } else if (!header.isEmpty() && !header.equalsIgnoreCase("base64")) {
            mime = header.trim();
        }
        if (header.toLowerCase().contains(";base64")) {
            saveBase64ToDownloads(fileName, mime, body);
        } else {
            try {
                String decodedText = Uri.decode(body);
                String b64 = Base64.encodeToString(decodedText.getBytes("UTF-8"), Base64.NO_WRAP);
                saveBase64ToDownloads(fileName, mime, b64);
            } catch (Exception e) {
                Toast.makeText(this, "保存导出文件失败：" + e.getMessage(), Toast.LENGTH_SHORT).show();
            }
        }
    }

    private void handleBlobUrlDownload(String blobUrl, String fileName, String mimeType) {
        if (webView == null) return;
        String js =
                "(function(u, fn, mt){" +
                "  try {" +
                "    fetch(u).then(function(r){ return r.blob(); }).then(function(b){" +
                "      var fr = new FileReader();" +
                "      fr.onloadend = function(){" +
                "        var res = String(fr.result || '');" +
                "        var idx = res.indexOf(',');" +
                "        var b64 = idx >= 0 ? res.slice(idx + 1) : '';" +
                "        if (b64 && window.__geminiAndroidDownload && typeof window.__geminiAndroidDownload.saveBase64File === 'function') {" +
                "          window.__geminiAndroidDownload.saveBase64File(fn, b.type || mt || 'application/octet-stream', b64);" +
                "        }" +
                "      };" +
                "      fr.readAsDataURL(b);" +
                "    }).catch(function(){});" +
                "  } catch (e) {}" +
                "})(" + JSONObject.quote(blobUrl) + "," + JSONObject.quote(fileName) + "," + JSONObject.quote(mimeType) + ");";
        webView.evaluateJavascript(js, null);
    }

    private void dispatchDownloadResult(String requestId, boolean ok, String savedName, long bytesWritten, String errorMsg, boolean cancelled) {
        if (requestId == null || requestId.trim().isEmpty() || webView == null) return;
        try {
            JSONObject obj = new JSONObject();
            obj.put("ok", ok);
            obj.put("savedName", savedName != null ? savedName : "");
            obj.put("bytesWritten", bytesWritten);
            obj.put("error", errorMsg != null ? errorMsg : "");
            obj.put("cancelled", cancelled);
            final String js =
                    "if (typeof window.__geminiAndroidDownloadResult === 'function') {" +
                    "  window.__geminiAndroidDownloadResult(" + JSONObject.quote(requestId) + ", " + obj.toString() + ");" +
                    "}";
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.evaluateJavascript(js, null);
                }
            });
        } catch (Exception ignored) {
        }
    }

    private File allocateNonCollidingFile(File dir, String safeName) throws Exception {
        String base = safeName;
        String ext = "";
        int dot = safeName.lastIndexOf('.');
        if (dot > 0 && dot < safeName.length() - 1) {
            base = safeName.substring(0, dot);
            ext = safeName.substring(dot);
        }
        for (int attempt = 0; attempt < 1000; attempt++) {
            String candidateName = attempt == 0 ? safeName : base + " (" + attempt + ")" + ext;
            File candidate = new File(dir, candidateName);
            if (candidate.createNewFile()) {
                return candidate;
            }
        }
        throw new IllegalStateException("同名文件过多，无法分配不冲突的文件名");
    }

    private void launchSafCreateDocument(String requestId, String safeName, String mime, byte[] bytes) {
        runOnUiThread(() -> {
            if (activeSafExport != null) {
                dispatchDownloadResult(requestId, false, "", 0L, "已有另一个保存对话框正在等待确认，请稍后重试", false);
                return;
            }
            try {
                activeSafExport = new PendingSafExport(requestId, safeName, mime, bytes);
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(mime);
                intent.putExtra(Intent.EXTRA_TITLE, safeName);
                startActivityForResult(intent, REQ_EXPORT_SAF);
            } catch (Exception e) {
                activeSafExport = null;
                String msg = "无法打开系统保存对话框：" + e.getMessage();
                Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                dispatchDownloadResult(requestId, false, "", 0L, msg, false);
            }
        });
    }

    private void saveBase64ToDownloads(String rawFileName, String rawMimeType, String base64Data) {
        saveBase64ToDownloadsWithCallback("", rawFileName, rawMimeType, base64Data);
    }

    private void saveBase64ToDownloadsWithCallback(String requestId, String rawFileName, String rawMimeType, String base64Data) {
        final String mime = (rawMimeType != null && !rawMimeType.trim().isEmpty())
                ? rawMimeType.trim()
                : "application/octet-stream";
        final String safeName = sanitizeDownloadFileName(rawFileName, mime);
        if (base64Data == null || base64Data.trim().isEmpty()) {
            runOnUiThread(() -> Toast.makeText(this, "导出文件内容为空", Toast.LENGTH_SHORT).show());
            dispatchDownloadResult(requestId, false, "", 0L, "导出文件内容为空", false);
            return;
        }
        ioExecutor.execute(() -> {
            try {
                // Reject oversized Base64 strings BEFORE decoding to avoid Dalvik/native heap spikes
                long maxBase64Len = (MAX_DOWNLOAD_BYTES * 4L) / 3L + 64L;
                if (base64Data.length() > maxBase64Len) {
                    String errMsg = "导出文件超过 25MB 上限";
                    runOnUiThread(() -> Toast.makeText(this, errMsg, Toast.LENGTH_SHORT).show());
                    dispatchDownloadResult(requestId, false, "", 0L, errMsg, false);
                    return;
                }
                byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                if (bytes.length > MAX_DOWNLOAD_BYTES) {
                    String errMsg = "导出文件超过 25MB 上限";
                    runOnUiThread(() -> Toast.makeText(this, errMsg, Toast.LENGTH_SHORT).show());
                    dispatchDownloadResult(requestId, false, "", 0L, errMsg, false);
                    return;
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    // API 29+: MediaStore.Downloads with IS_PENDING=1 -> flush -> IS_PENDING=0 + readback verify!
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    ContentResolver resolver = getContentResolver();
                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) {
                        throw new IllegalStateException("无法创建下载文件");
                    }
                    try {
                        try (OutputStream out = resolver.openOutputStream(uri)) {
                            if (out == null) throw new IllegalStateException("无法打开输出流");
                            out.write(bytes);
                            out.flush();
                        }
                        ContentValues doneVals = new ContentValues();
                        doneVals.put(MediaStore.Downloads.IS_PENDING, 0);
                        resolver.update(uri, doneVals, null, null);

                        String finalName = queryDisplayName(uri);
                        if (finalName == null || finalName.trim().isEmpty()) finalName = safeName;
                        long writtenSize = queryFileSize(uri);
                        if (writtenSize >= 0 && writtenSize != bytes.length) {
                            throw new IllegalStateException("落盘字节校验不一致");
                        }
                        final String okName = finalName;
                        runOnUiThread(() -> Toast.makeText(this, "已保存到下载目录：" + okName, Toast.LENGTH_SHORT).show());
                        dispatchDownloadResult(requestId, true, okName, bytes.length, "", false);
                    } catch (Exception writeErr) {
                        try {
                            resolver.delete(uri, null, null);
                        } catch (Exception ignored) {}
                        throw writeErr;
                    }
                } else {
                    // API 24-28: Verify WRITE_EXTERNAL_STORAGE runtime permission; if not granted, fall back to SAF picker!
                    boolean hasLegacyWritePerm =
                            checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
                    if (!hasLegacyWritePerm) {
                        launchSafCreateDocument(requestId, safeName, mime, bytes);
                        return;
                    }
                    File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null || (!dir.exists() && !dir.mkdirs())) {
                        launchSafCreateDocument(requestId, safeName, mime, bytes);
                        return;
                    }
                    // NEVER overwrite existing file with the same name! Allocate unique filename atomically.
                    File outFile = allocateNonCollidingFile(dir, safeName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                        fos.flush();
                        try {
                            fos.getFD().sync();
                        } catch (Exception ignored) {}
                    }
                    if (!outFile.exists() || outFile.length() != bytes.length) {
                        throw new IllegalStateException("落盘字节校验失败");
                    }
                    final String actualName = outFile.getName();
                    runOnUiThread(() -> Toast.makeText(this, "已保存到下载目录：" + actualName, Toast.LENGTH_SHORT).show());
                    dispatchDownloadResult(requestId, true, actualName, bytes.length, "", false);
                }
            } catch (Exception e) {
                String errMsg = "保存文件失败：" + e.getMessage();
                runOnUiThread(() -> Toast.makeText(this, errMsg, Toast.LENGTH_SHORT).show());
                dispatchDownloadResult(requestId, false, "", 0L, errMsg, false);
            }
        });
    }

    private class AndroidDownloadBridge {
        @JavascriptInterface
        public boolean saveBase64FileAsync(String requestId, String fileName, String mimeType, String base64Data) {
            if (requestId == null || requestId.trim().isEmpty()) {
                return false;
            }
            saveBase64ToDownloadsWithCallback(requestId.trim(), fileName, mimeType, base64Data);
            return true;
        }

        @JavascriptInterface
        public boolean saveBase64File(String fileName, String mimeType, String base64Data) {
            saveBase64ToDownloads(fileName, mimeType, base64Data);
            return true;
        }
    }

    private class AndroidShareBridge {
        @JavascriptInterface
        public String peekPendingShare() {
            synchronized (shareQueueLock) {
                QueuedShare head = pendingShareQueue.peekFirst();
                return head != null ? head.payloadJson : "";
            }
        }

        @JavascriptInterface
        public boolean ackPendingShare(String shareId) {
            if (shareId == null || shareId.trim().isEmpty()) return false;
            boolean removed = false;
            boolean hasMore = false;
            synchronized (shareQueueLock) {
                QueuedShare head = pendingShareQueue.peekFirst();
                if (head != null && head.shareId.equals(shareId.trim())) {
                    pendingShareQueue.removeFirst();
                    pendingShareQueueBytes = Math.max(0L, pendingShareQueueBytes - head.byteSize);
                    removed = true;
                } else {
                    for (QueuedShare q : pendingShareQueue) {
                        if (q.shareId.equals(shareId.trim())) {
                            pendingShareQueue.remove(q);
                            pendingShareQueueBytes = Math.max(0L, pendingShareQueueBytes - q.byteSize);
                            removed = true;
                            break;
                        }
                    }
                }
                hasMore = !pendingShareQueue.isEmpty();
            }
            if (hasMore && pageLoaded) {
                runOnUiThread(() -> dispatchPendingShareToWeb());
            }
            return removed;
        }

        @JavascriptInterface
        public String consumePendingShare() {
            synchronized (shareQueueLock) {
                QueuedShare head = pendingShareQueue.pollFirst();
                if (head == null) return "";
                pendingShareQueueBytes = Math.max(0L, pendingShareQueueBytes - head.byteSize);
                return head.payloadJson;
            }
        }

        /**
         * Platform logout / account switch from the web layer. Drops the
         * WebView back stack, HTTP cache and form data, and any shares
         * queued by the previous account, so Back can never re-enter the
         * previous account's pages and its files never reach the next
         * account's composer. The replacement document's onPageFinished
         * clears history once more (see clearHistoryOnNextPageFinished).
         */
        @JavascriptInterface
        public void onLogout() {
            synchronized (shareQueueLock) {
                pendingShareQueue.clear();
                pendingShareQueueBytes = 0L;
            }
            clearHistoryOnNextPageFinished = true;
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.clearHistory();
                    webView.clearCache(true);
                    webView.clearFormData();
                }
                CookieManager.getInstance().flush();
            });
        }

        @JavascriptInterface
        public void openServerSettings() {
            runOnUiThread(() -> showSetupView(getSavedServerUrl()));
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_EXPORT_SAF) {
            final PendingSafExport pending = activeSafExport;
            activeSafExport = null;
            if (pending == null) return;
            if (resultCode != RESULT_OK || data == null || data.getData() == null) {
                String msg = "已取消保存或未授予存储权限";
                Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                dispatchDownloadResult(pending.requestId, false, "", 0L, msg, true);
                return;
            }
            final Uri targetUri = data.getData();
            ioExecutor.execute(() -> {
                try {
                    try (OutputStream out = getContentResolver().openOutputStream(targetUri)) {
                        if (out == null) throw new IllegalStateException("无法打开目标文件输出流");
                        out.write(pending.bytes);
                        out.flush();
                    }
                    String savedName = queryDisplayName(targetUri);
                    if (savedName == null || savedName.trim().isEmpty()) savedName = pending.fileName;
                    final String finalName = savedName;
                    runOnUiThread(() -> Toast.makeText(this, "已保存文件：" + finalName, Toast.LENGTH_SHORT).show());
                    dispatchDownloadResult(pending.requestId, true, finalName, pending.bytes.length, "", false);
                } catch (Exception e) {
                    String msg = "保存文件失败：" + e.getMessage();
                    runOnUiThread(() -> Toast.makeText(this, msg, Toast.LENGTH_SHORT).show());
                    dispatchDownloadResult(pending.requestId, false, "", 0L, msg, false);
                }
            });
            return;
        }
        if (requestCode == REQ_FILE_CHOOSER && filePathCallback != null) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    ClipData cd = data.getClipData();
                    results = new Uri[cd.getItemCount()];
                    for (int i = 0; i < cd.getItemCount(); i++) {
                        results[i] = cd.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            if (results == null && resultCode == RESULT_OK && pendingCameraUri != null) {
                results = new Uri[]{pendingCameraUri};
            }
            pendingCameraUri = null;
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_AUDIO_PERMISSION && pendingWebPermission != null) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                pendingWebPermission.grant(pendingWebPermission.getResources());
            } else {
                pendingWebPermission.deny();
            }
            pendingWebPermission = null;
        }
    }
}
