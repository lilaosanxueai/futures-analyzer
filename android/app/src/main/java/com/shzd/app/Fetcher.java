package com.shzd.app;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/**
 * /proxy 的转发逻辑。纯 Java、不引用任何安卓的类型，所以能在电脑上用 javac 编译、对着真实的新浪 / DeepSeek
 * 接口跑一遍（android\test\FetcherTest.java）；MainActivity 只负责把网页层的请求交给它、把结果包成 WebResourceResponse。
 * 与 devserver.py 里的 _proxy 行为一致，电脑上调试网页层时两条路径可以互换。
 */
public final class Fetcher {
    public static final String SINA_REFERER = "https://finance.sina.com.cn";
    public static final String USER_AGENT =
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
    /** 允许转发到的域名（写死；页面给的其它地址一律拒绝） */
    public static final Set<String> PROXY_HOSTS = new HashSet<>(Arrays.asList(
            "hq.sinajs.cn", "stock2.finance.sina.com.cn", "api.deepseek.com"));
    public static final int MAX_BODY = 4 * 1024 * 1024;

    /** 一次转发的结果：上游的状态码原样带回去（页面据此提示 Key 无效、余额不足），正文已转成 UTF-8 文本 */
    public static final class Result {
        public final int status;
        public final String text;

        Result(int status, String text) {
            this.status = status;
            this.text = text;
        }
    }

    private Fetcher() {}

    public static Result run(String rawQuery, Map<String, String[]> bodies) {
        return run(rawQuery, bodies, MAX_BODY);
    }

    /**
     * @param rawQuery /proxy? 后面那一串没解码过的查询串（URLSearchParams 的格式：空格是 +，其它转义是 %XX）
     * @param bodies   网页层暂存的请求体：bid → [正文, Authorization 首部]；POST 时取走，只能用一次
     * @param maxBody  最多读多少字节
     */
    public static Result run(String rawQuery, Map<String, String[]> bodies, int maxBody) {
        Map<String, String> q = parseQuery(rawQuery);
        String target = q.get("u");
        String method = "POST".equalsIgnoreCase(q.get("m")) ? "POST" : "GET";
        String enc = q.get("enc");
        URL url;
        try {
            url = new URL(target == null ? "" : target);
        } catch (Exception e) {
            return new Result(400, "bad url");
        }
        String host = url.getHost();
        // 只放行写死的三个域名（https、默认端口），别的地址一律拒绝
        boolean allowed = "https".equals(url.getProtocol()) && host != null && PROXY_HOSTS.contains(host)
                && (url.getPort() == -1 || url.getPort() == 443);
        if (!allowed) return new Result(403, "blocked host");
        boolean isSina = host.endsWith("sinajs.cn") || host.endsWith("sina.com.cn");

        String body = null;
        String auth = null;
        if ("POST".equals(method)) {
            if (!"api.deepseek.com".equals(host) || !"/chat/completions".equals(url.getPath())) {
                return new Result(403, "blocked endpoint");
            }
            String bid = q.get("bid");
            String[] got = (bodies == null || bid == null) ? null : bodies.remove(bid);
            if (got == null || got.length < 1 || got[0] == null) return new Result(400, "missing body");
            body = got[0];
            auth = got.length > 1 ? got[1] : null;
        }

        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) url.openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout("POST".equals(method) ? 90000 : 15000);
            c.setRequestMethod(method);
            // 白名单只管第一个地址：上游要是想跳转到别处，不跟，把 3xx 原样交给页面
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", USER_AGENT);
            if (isSina) c.setRequestProperty("Referer", SINA_REFERER);
            if (auth != null && !auth.isEmpty()) c.setRequestProperty("Authorization", auth);
            if (body != null) {
                // 请求体只有几 KB，直接交给 HttpURLConnection 缓存着发（不设流式上传）：
                // 电脑的 JDK 在流式上传时碰到上游回 401 会拿不到回应正文（getErrorStream 是空的），页面就看不到 Key 错在哪
                byte[] b = body.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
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
            byte[] raw = readUpTo(in, maxBody);
            String text = new String(raw, "gbk".equalsIgnoreCase(enc) ? "GBK" : StandardCharsets.UTF_8.name());
            return new Result(status, text);
        } catch (IOException e) {
            return new Result(502, "upstream error: " + e.getClass().getSimpleName());
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** 按表单规则拆查询串；转义不合法的那一段就原样留着（后面白名单会拒绝它） */
    public static Map<String, String> parseQuery(String raw) {
        Map<String, String> q = new HashMap<>();
        if (raw == null) return q;
        for (String part : raw.split("&")) {
            int i = part.indexOf('=');
            String k = i < 0 ? part : part.substring(0, i);
            String v = i < 0 ? "" : part.substring(i + 1);
            q.put(form(k), form(v));
        }
        return q;
    }

    private static String form(String s) {
        try {
            // 指定字符集的这个重载把「字符集不存在」也声明成受检异常（UTF-8 一定存在）；转义不合法是 IllegalArgumentException
            return URLDecoder.decode(s, "UTF-8");
        } catch (IOException | IllegalArgumentException e) {
            return s;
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
