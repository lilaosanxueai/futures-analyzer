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

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 散户之盾 · 手机独立版的原生外壳。
 *
 * 页面（assets/ 里的 index.html 等）从一个并不存在的域名 https://app.shzd.local/ 加载：shouldInterceptRequest
 * 把这个域名下的请求就地映射到安装包里的文件，所以离线也能打开。页面要取新浪行情、调 DeepSeek 时走 /proxy，
 * 由这里按写死的白名单转发——网页层自己永远不直接连外网（index.html 的 CSP 也挡着）。
 * 新浪行情接口不带 Referer 会返回 403，Referer 也只能在这一层加。
 */
public class MainActivity extends Activity {
    private static final String TAG = "SZD";
    private static final String HOST = "app.shzd.local";
    private static final String ORIGIN = "https://" + HOST + "/";
    private static final String SINA_REFERER = "https://finance.sina.com.cn";
    private static final String USER_AGENT =
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
    /** 允许转发到的域名（写死；页面给的其它地址一律拒绝） */
    private static final Set<String> PROXY_HOSTS = new HashSet<>(Arrays.asList(
            "hq.sinajs.cn", "stock2.finance.sina.com.cn", "api.deepseek.com"));
    /** 允许从网页层带过去的首部（其余一律不带） */
    private static final Set<String> PROXY_HEADERS = new HashSet<>(Arrays.asList("Authorization", "Content-Type"));
    private static final int MAX_BODY = 4 * 1024 * 1024;
    private static final Map<String, String> NO_STORE = new HashMap<>();

    static {
        NO_STORE.put("Cache-Control", "no-store");
    }

    private WebView web;
    /** 网页层暂存的请求体：WebView 拿不到 fetch 的 POST 正文，只能由 JS 先经 SzdNative.put 存进来，proxy 再凭 bid 取 */
    private final ConcurrentHashMap<String, String> bodies = new ConcurrentHashMap<>();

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
        public void put(String id, String payload) {
            if (id == null || payload == null || payload.isEmpty() || payload.length() > 1_000_000) return;
            if (bodies.size() > 32) bodies.clear();   // 正常情况下一个请求用完就取走，这里只是兜底防止堆积
            bodies.put(id, payload);
        }

        /**
         * 交易时段屏幕常亮。页面按「开关开着 + 自选里有品种正在交易」来调，离开交易时段会调回 false；
         * 这里不自己判断时段，免得两边口径不一致。
         */
        @JavascriptInterface
        public void keepOn(final boolean on) {
            runOnUiThread(() -> web.setKeepScreenOn(on));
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
                if ("/proxy".equals(path)) return proxy(uri);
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
     * 白名单转发。参数：u=目标地址 m=方法 enc=响应编码（gbk 用于新浪 hq） bid=请求体暂存 id。
     * 与 devserver.py 里的 _proxy 行为一致，电脑上调试网页层时两条路径可以互换。
     */
    private WebResourceResponse proxy(Uri uri) {
        String target = uri.getQueryParameter("u");
        String method = "POST".equalsIgnoreCase(uri.getQueryParameter("m")) ? "POST" : "GET";
        String enc = uri.getQueryParameter("enc");
        String bid = uri.getQueryParameter("bid");
        URL url;
        try {
            url = new URL(target == null ? "" : target);
        } catch (Exception e) {
            return plain(400, "bad url");
        }
        String host = url.getHost();
        boolean allowed = "https".equals(url.getProtocol()) && host != null && PROXY_HOSTS.contains(host)
                && (url.getPort() == -1 || url.getPort() == 443);
        if (!allowed) return plain(403, "blocked host");
        boolean isSina = host.endsWith("sinajs.cn") || host.endsWith("sina.com.cn");

        String body = null;
        Map<String, String> headers = new HashMap<>();
        if ("POST".equals(method)) {
            if (!"api.deepseek.com".equals(host) || !"/chat/completions".equals(url.getPath())) {
                return plain(403, "blocked endpoint");
            }
            String payload = bid == null ? null : bodies.remove(bid);
            if (payload == null) return plain(400, "missing body");
            try {
                JSONObject o = new JSONObject(payload);
                body = o.optString("body", "");
                JSONObject h = o.optJSONObject("headers");
                if (h != null) {
                    Iterator<String> it = h.keys();
                    while (it.hasNext()) {
                        String k = it.next();
                        if (PROXY_HEADERS.contains(k)) headers.put(k, h.optString(k, ""));
                    }
                }
            } catch (Exception e) {
                return plain(400, "bad payload");
            }
        }

        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) url.openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout("POST".equals(method) ? 90000 : 15000);
            c.setRequestMethod(method);
            c.setRequestProperty("User-Agent", USER_AGENT);
            if (isSina) c.setRequestProperty("Referer", SINA_REFERER);
            for (Map.Entry<String, String> e : headers.entrySet()) c.setRequestProperty(e.getKey(), e.getValue());
            if (body != null) {
                byte[] b = body.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(b.length);
                c.setRequestProperty("Content-Type", "application/json");
                OutputStream os = c.getOutputStream();
                try {
                    os.write(b);
                } finally {
                    os.close();
                }
            }
            int status = c.getResponseCode();
            InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
            byte[] raw = readUpTo(in, MAX_BODY);
            String text = new String(raw, "gbk".equalsIgnoreCase(enc) ? "GBK" : StandardCharsets.UTF_8.name());
            // 统一转成 UTF-8 文本交给页面（上游状态码原样带回去，页面据此提示 Key 无效 / 余额不足等）
            return new WebResourceResponse("text/plain; charset=utf-8", "utf-8", status, "OK", NO_STORE,
                    new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8)));
        } catch (IOException e) {
            Log.w(TAG, "proxy " + method + " " + host + " failed: " + e);
            return plain(502, "upstream error: " + e.getClass().getSimpleName());
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private static byte[] readUpTo(InputStream in, int max) throws IOException {
        if (in == null) return new byte[0];
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) {
                bos.write(buf, 0, n);
                if (bos.size() > max) break;
            }
            return bos.toByteArray();
        } finally {
            in.close();
        }
    }
}
