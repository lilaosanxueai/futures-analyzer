package com.shzd.app;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 散户之盾 · 手机独立版的原生外壳。
 *
 * 页面（assets/ 里的 index.html 等）从一个并不存在的域名 https://app.shzd.local/ 加载：shouldInterceptRequest
 * 把这个域名下的请求就地映射到安装包里的文件，所以离线也能打开。页面要取新浪行情、调 DeepSeek 时走 /proxy，
 * 由 Fetcher 按写死的白名单转发——网页层自己永远不直接连外网（index.html 的 CSP 也挡着）。
 * 新浪行情接口不带 Referer 会返回 403，Referer 也只能在这一层加。
 */
public class MainActivity extends Activity {
    private static final String TAG = "SZD";
    private static final String HOST = "app.shzd.local";
    private static final String ORIGIN = "https://" + HOST + "/";
    private static final Map<String, String> NO_STORE = new HashMap<>();

    static {
        NO_STORE.put("Cache-Control", "no-store");
    }

    private WebView web;
    /** 网页层暂存的请求体：WebView 拿不到 fetch 的 POST 正文，只能由 JS 先经 SzdNative.put 存进来，proxy 再凭 bid 取。
     *  值是 [正文, Authorization 首部] */
    private final ConcurrentHashMap<String, String[]> bodies = new ConcurrentHashMap<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);   // 自选、Key、日线缓存都放在这个应用自己的 localStorage 里
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setMediaPlaybackRequiresUserGesture(true);
        // 跟着系统的字体大小走（系统里调大了字，这里也跟着大），但夹在 85%~120%：再大会把行情卡、自检卡挤坏
        float fontScale = getResources().getConfiguration().fontScale;
        s.setTextZoom((int) Math.max(85, Math.min(120, Math.round(100 * fontScale))));
        web.setBackgroundColor(0xFF0B1220);
        web.addJavascriptInterface(new Bridge(), "SzdNative");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                Log.d(TAG, "console " + m.messageLevel() + ": " + m.message() + " @" + m.lineNumber());
                return true;
            }
        });
        setContentView(web);
        web.loadUrl(ORIGIN);
    }

    /** 返回键 = 关掉品种页 / 设置弹层（页面用 history.pushState 记了层级），到顶了才退出 */
    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.removeJavascriptInterface("SzdNative");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    // ---------------------------------------------------------------- 网页层可调用的桥

    private final class Bridge {
        @JavascriptInterface
        public void put(String id, String body, String auth) {
            if (id == null || id.isEmpty() || body == null || body.isEmpty() || body.length() > 1_000_000) return;
            if (bodies.size() > 32) bodies.clear();   // 正常情况下一个请求用完就取走，这里只是兜底防止堆积
            bodies.put(id, new String[] {body, auth == null ? "" : auth});
        }

        /**
         * 交易时段屏幕常亮。页面按「开关开着 + 自选里有品种正在交易」来调，离开交易时段会调回 false；
         * 这里不自己判断时段，免得两边口径不一致。
         */
        @JavascriptInterface
        public void keepOn(final boolean on) {
            runOnUiThread(() -> { if (web != null) web.setKeepScreenOn(on); });
        }
    }

    // ---------------------------------------------------------------- 请求拦截：自己的文件 + /proxy

    private final class Client extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
            Uri uri = req.getUrl();
            if (!HOST.equals(uri.getHost())) return plain(403, "blocked: only " + HOST);
            String path = uri.getPath() == null ? "" : uri.getPath();
            try {
                if ("/proxy".equals(path)) {
                    Fetcher.Result r = Fetcher.run(uri.getEncodedQuery(), bodies);
                    if (r.status == 502) Log.w(TAG, "proxy failed: " + r.text);
                    return text(r.status, r.text);
                }
                return asset(path);
            } catch (Exception e) {
                Log.w(TAG, "intercept error " + path, e);
                return plain(500, "error: " + e.getClass().getSimpleName());
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri uri = req.getUrl();
            if (HOST.equals(uri.getHost()) && "https".equals(uri.getScheme())) return false;   // 自己的页面
            // 页面里不该有外链；真有就交给系统浏览器，不在这个 WebView 里打开
            if (req.isForMainFrame() && ("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                }
            }
            return true;
        }
    }

    /** 把 https://app.shzd.local/xxx 映射到安装包里的 assets/xxx */
    private WebResourceResponse asset(String path) {
        String p = path.equals("/") ? "/index.html" : path;
        if (p.contains("..")) return plain(404, "not found");
        try {
            InputStream in = getAssets().open(p.substring(1));
            return new WebResourceResponse(mime(p), "utf-8", 200, "OK", NO_STORE, in);
        } catch (IOException e) {
            return plain(404, "not found: " + p);
        }
    }

    private static String mime(String p) {
        int i = p.lastIndexOf('.');
        String ext = i < 0 ? "" : p.substring(i + 1).toLowerCase();
        switch (ext) {
            case "html": return "text/html";
            case "js": return "application/javascript";
            case "css": return "text/css";
            case "json": return "application/json";
            case "png": return "image/png";
            case "svg": return "image/svg+xml";
            default: return "application/octet-stream";
        }
    }

    private static WebResourceResponse plain(int status, String msg) {
        return new WebResourceResponse("text/plain; charset=utf-8", "utf-8", status, "OK", NO_STORE,
                new ByteArrayInputStream(msg.getBytes(StandardCharsets.UTF_8)));
    }

    /**
     * 上游的回应原样交给页面：状态码照带（页面据此提示 Key 无效、余额不足），正文已经由 Fetcher 转成 UTF-8 文本。
     * /proxy 的参数：u=目标地址 m=方法 enc=响应编码（gbk 用于新浪 hq） bid=请求体暂存 id。
     */
    private static WebResourceResponse text(int status, String body) {
        return new WebResourceResponse("text/plain; charset=utf-8", "utf-8", status, "OK", NO_STORE,
                new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }
}
