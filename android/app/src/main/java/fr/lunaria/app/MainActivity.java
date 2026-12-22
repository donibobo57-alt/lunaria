package fr.lunaria.app;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.graphics.Color;
import android.view.View;
import android.webkit.*;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
    private static final String APP_URL = "https://lunaria-xbs9.onrender.com/";
    private static final int FILE_CHOOSER_REQUEST = 4102;
    private WebView webView;
    private LinearLayout errorView;
    private ValueCallback<Uri[]> pendingFileCallback;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.rgb(25,22,38));
        getWindow().setNavigationBarColor(Color.rgb(25,22,38));
        buildLayout();
        if (state == null) webView.loadUrl(APP_URL); else webView.restoreState(state);
    }

    private void buildLayout() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.rgb(23,21,34));
        webView = new WebView(this);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setLoadsImagesAutomatically(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        webView.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFileCallback != null) pendingFileCallback.onReceiveValue(null);
                pendingFileCallback = callback;
                Intent intent = params.createIntent();
                try {
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST);
                    return true;
                } catch (Exception error) {
                    pendingFileCallback = null;
                    callback.onReceiveValue(null);
                    return false;
                }
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            private boolean handleNavigation(Uri uri) {
                int port = uri.getPort();
                if ("https".equalsIgnoreCase(uri.getScheme()) &&
                    "lunaria-xbs9.onrender.com".equalsIgnoreCase(uri.getHost()) &&
                    (port == -1 || port == 443)) {
                    return false;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                    // Unknown or unsupported external schemes stay outside the WebView.
                }
                return true;
            }

            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                return handleNavigation(r.getUrl());
            }

            @Override public boolean shouldOverrideUrlLoading(WebView v, String url) {
                return handleNavigation(Uri.parse(url));
            }
            @Override public void onPageFinished(WebView v, String url) {
                webView.setVisibility(View.VISIBLE); errorView.setVisibility(View.GONE);
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) { webView.setVisibility(View.GONE); errorView.setVisibility(View.VISIBLE); }
            }
            @Override public void onReceivedSslError(WebView v, SslErrorHandler h, android.net.http.SslError e) {
                h.cancel(); webView.setVisibility(View.GONE); errorView.setVisibility(View.VISIBLE);
            }
        });
        errorView = new LinearLayout(this);
        errorView.setOrientation(LinearLayout.VERTICAL);
        errorView.setGravity(android.view.Gravity.CENTER);
        errorView.setPadding(28,28,28,28);
        errorView.setVisibility(View.GONE);
        TextView msg = new TextView(this);
        msg.setText("Lunaria ne peut pas se connecter. Vérifie ta connexion puis réessaie.");
        msg.setTextColor(Color.WHITE); msg.setTextSize(17); msg.setGravity(android.view.Gravity.CENTER);
        errorView.addView(msg);
        TextView retry = new TextView(this);
        retry.setText("Réessayer"); retry.setTextColor(Color.WHITE); retry.setTextSize(16);
        retry.setGravity(android.view.Gravity.CENTER); retry.setPadding(24,18,24,18);
        retry.setOnClickListener(v -> { errorView.setVisibility(View.GONE); webView.setVisibility(View.VISIBLE); webView.loadUrl(APP_URL); });
        errorView.addView(retry);
        root.addView(webView, new LinearLayout.LayoutParams(-1,0,1));
        root.addView(errorView, new LinearLayout.LayoutParams(-1,0,1));
        setContentView(root);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQUEST && pendingFileCallback != null) {
            Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            pendingFileCallback.onReceiveValue(results);
            pendingFileCallback = null;
        }
    }

    @Override protected void onSaveInstanceState(Bundle out) { if (webView != null) webView.saveState(out); super.onSaveInstanceState(out); }
    @Override public void onBackPressed() { if (webView != null && webView.canGoBack()) webView.goBack(); else super.onBackPressed(); }
    @Override protected void onDestroy() {
        if (pendingFileCallback != null) { pendingFileCallback.onReceiveValue(null); pendingFileCallback = null; }
        if (webView != null) { webView.destroy(); webView = null; }
        super.onDestroy();
    }
}