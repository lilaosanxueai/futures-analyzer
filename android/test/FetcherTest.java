import com.shzd.app.Fetcher;

import java.io.OutputStream;
import java.io.PrintStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.HashMap;
import java.util.Map;

/**
 * 在电脑上跑安装包里那份转发逻辑（Fetcher.java）：先验查询串解码和白名单（都不联网），再对着真实的新浪、
 * DeepSeek 接口跑一遍。用法（android 目录）：test_java.bat
 *
 * 联网那几项需要电脑能直连新浪和 DeepSeek。DeepSeek 那一项用的是假的 Key：只验「状态码和正文原样带回」，不花钱。
 * 结果同时写一份 UTF-8 的 build\jvm\FetcherTest.log（控制台里中文可能是乱码，看这个文件）。
 */
public class FetcherTest {
    static final String HQ = "https://hq.sinajs.cn/list=nf_MA0,nf_RB0";
    static final String INTL = "https://hq.sinajs.cn/list=hf_CL,hf_OIL,hf_GC,DINIW";
    // K 线现在的前缀（斜杠）。新浪 2026-12-05 把下划线的旧地址 /futures_api/ 下线了，一律 404
    static final String KLINE = "https://stock2.finance.sina.com.cn/futures/api/jsonp.php/";
    static final String DAY = KLINE + "var%20_V21052021_4_12=/InnerFuturesNewService.getDailyKLine?symbol=MA0&type=2021_04_12";
    static final String MIN = KLINE + "=/InnerFuturesNewService.getFewMinLine?symbol=MA0&type=1";
    static final String CHAT = "https://api.deepseek.com/chat/completions";

    static int fails = 0, passes = 0;
    static PrintStream log;

    public static void main(String[] args) throws Exception {
        try (OutputStream f = Files.newOutputStream(Paths.get("build", "jvm", "FetcherTest.log"))) {
            log = new PrintStream(f, true, "UTF-8");
            run();
        }
        say("");
        say(fails == 0 ? "ALL " + passes + " CHECKS PASSED" : fails + " FAILED, " + passes + " passed");
        System.exit(fails == 0 ? 0 : 1);
    }

    static void run() throws Exception {
        Map<String, String[]> none = new HashMap<>();

        say("== 1. query string decoding");
        Map<String, String> q = Fetcher.parseQuery("u=https%3A%2F%2Fhq.sinajs.cn%2Flist%3Dnf_MA0&enc=gbk&m=POST");
        check("u is form-decoded", "https://hq.sinajs.cn/list=nf_MA0".equals(q.get("u")));
        check("enc", "gbk".equals(q.get("enc")));
        check("m", "POST".equals(q.get("m")));
        q = Fetcher.parseQuery("a=1+b%2Bc&d=%E4%B8%AD&novalue&empty=");
        check("+ is space and %2B is plus", "1 b+c".equals(q.get("a")));
        check("utf-8 percent escapes", "中".equals(q.get("d")));
        check("key without = is empty", "".equals(q.get("novalue")));
        check("key with empty value", "".equals(q.get("empty")));
        q = Fetcher.parseQuery("x=%ZZ");
        check("bad escape kept raw", "%ZZ".equals(q.get("x")));
        check("null query is empty", Fetcher.parseQuery(null).isEmpty());

        say("== 2. whitelist (no network)");
        check("http is refused", is(qs("u", "http://hq.sinajs.cn/list=nf_MA0"), 403, "blocked host", none));
        check("port 8443 is refused", is(qs("u", "https://hq.sinajs.cn:8443/list=nf_MA0"), 403, "blocked host", none));
        check("suffix domain is refused", is(qs("u", "https://hq.sinajs.cn.evil.example/list=nf_MA0"), 403, "blocked host", none));
        check("other host is refused", is(qs("u", "https://example.com/"), 403, "blocked host", none));
        check("ftp is refused", is(qs("u", "ftp://hq.sinajs.cn/x"), 403, "blocked host", none));
        check("empty target is 400", is("u=", 400, "bad url", none));
        check("null query is 400", is(null, 400, "bad url", none));
        check("no query at all is 400", is("", 400, "bad url", none));
        check("POST to sina is refused", is(qs("u", HQ, "m", "POST"), 403, "blocked endpoint", none));
        check("POST to other deepseek path is refused", is(qs("u", "https://api.deepseek.com/user/balance", "m", "POST"), 403, "blocked endpoint", none));
        check("POST without bid is 400 (no null-pointer)", is(qs("u", CHAT, "m", "POST"), 400, "missing body", none));
        check("POST with unknown bid is 400", is(qs("u", CHAT, "m", "POST", "bid", "nope"), 400, "missing body", none));
        check("POST with null bodies map is 400", Fetcher.run(qs("u", CHAT, "m", "POST"), null).status == 400);
        check("lowercase m=post still means POST", is(qs("u", HQ, "m", "post"), 403, "blocked endpoint", none));

        say("== 3. real GET: sina quotes (gbk)");
        Fetcher.Result r = timed("hq", () -> Fetcher.run(qs("u", HQ, "enc", "gbk"), none));
        check("status 200", r != null && r.status == 200, r);
        check("has MA0", r != null && r.text.contains("var hq_str_nf_MA0="), r);
        check("has RB0", r != null && r.text.contains("var hq_str_nf_RB0="), r);
        String line = r == null ? "" : field(r.text, "nf_MA0");
        String[] f = line.split(",");
        say("     MA0: name=" + f[0] + " last=" + (f.length > 8 ? f[8] : "?") + " prev settle=" + (f.length > 10 ? f[10] : "?"));
        check("gbk chinese name decoded (甲醇)", f[0].startsWith("甲醇"));
        check("has a price", f.length > 8 && Double.parseDouble(f[8]) > 0);
        check("no replacement chars", r != null && !r.text.contains("\uFFFD"));
        r = timed("hq, null bodies map", () -> Fetcher.run(qs("u", HQ, "enc", "gbk"), null));
        check("GET works without any bodies map", r != null && r.status == 200, r);

        say("== 4. real GET: daily kline (utf-8)");
        r = timed("day", () -> Fetcher.run(qs("u", DAY, "enc", "utf-8"), none));
        check("status 200", r != null && r.status == 200, r);
        check("has dated rows", r != null && r.text.contains("\"d\":\"20"), r);
        check("long enough", r != null && r.text.length() > 20000, r);
        String first = r == null ? "" : r.text;
        int lastD = first.lastIndexOf("\"d\":\"");
        say("     rows=" + count(first, "\"d\":\"") + " latest=" + (lastD < 0 ? "?" : first.substring(lastD + 5, lastD + 15)));
        if (r != null && r.status == 200) {
            Fetcher.Result cut = Fetcher.run(qs("u", DAY, "enc", "utf-8"), none, 2000);
            int bytes = cut.text.getBytes(StandardCharsets.UTF_8).length;
            check("size cap: stops reading shortly after the cap (" + bytes + " bytes)", bytes >= 2000 && bytes <= 2000 + 16384);
        }

        say("== 5. real GET: 1-minute line (utf-8)");
        r = timed("min", () -> Fetcher.run(qs("u", MIN, "enc", "utf-8"), none));
        check("status 200", r != null && r.status == 200, r);
        check("has dated rows", r != null && r.text.contains("\"d\":\""), r);
        say("     rows=" + (r == null ? 0 : count(r.text, "\"d\":\"")));
        r = timed("min explicit :443", () -> Fetcher.run(qs("u", MIN.replace("sina.com.cn/", "sina.com.cn:443/"), "enc", "utf-8"), none));
        check("explicit port 443 is allowed", r != null && r.status == 200, r);

        say("== 6. real GET: international quotes (gbk)");
        r = timed("intl", () -> Fetcher.run(qs("u", INTL, "enc", "gbk"), none));
        check("status 200", r != null && r.status == 200, r);
        check("has CL and GC", r != null && r.text.contains("var hq_str_hf_CL=") && r.text.contains("var hq_str_hf_GC="), r);
        check("no replacement chars", r != null && !r.text.contains("\uFFFD"));

        say("== 6b. upstream error on GET: a kline path sina retired on 2026-12-05");
        r = timed("retired path", () -> Fetcher.run(qs("u", MIN.replace("futures/api/", "futures_api/"), "enc", "utf-8"), none));
        // 新浪哪天又把它放出来就当 200 通过；否则状态码和正文都要原样带回（2026-12-05 是 404 "File not found."）
        check("404 passed through with its body", r != null && (r.status == 200 || (r.status == 404 && !r.text.isEmpty())), r);
        if (r != null && r.status != 200) say("     upstream said: " + r.text.trim());

        say("== 7. real POST: deepseek with a FAKE key (status + body passed through)");
        String req = "{\"model\":\"deepseek-chat\",\"messages\":[{\"role\":\"user\",\"content\":\"OK\"}],\"max_tokens\":1}";
        Map<String, String[]> bodies = new HashMap<>();
        bodies.put("t1", new String[] {req, "Bearer sk-not-a-real-key-for-testing"});
        r = timed("chat fake key", () -> Fetcher.run(qs("u", CHAT, "m", "POST", "enc", "utf-8", "bid", "t1"), bodies));
        check("status 401", r != null && r.status == 401, r);
        check("error json passed through", r != null && r.text.contains("\"error\""), r);
        if (r == null || !r.text.contains("\"error\"")) diag();
        check("body was consumed (second run with same bid is 400)", is(qs("u", CHAT, "m", "POST", "bid", "t1"), 400, "missing body", bodies));
        bodies.put("t2", new String[] {req, ""});
        r = timed("chat no auth", () -> Fetcher.run(qs("u", CHAT, "m", "POST", "bid", "t2"), bodies));
        check("no auth is 401 too", r != null && r.status == 401, r);
        check("no-auth error json passed through", r != null && r.text.contains("\"error\""), r);
    }

    /** 出错时正文读空了才跑：同一个 POST 不经 Fetcher、用最朴素的写法再发一遍，把回应的头和两个流的情况打出来。
     *  如果这里也读不到正文，问题在上游或 JDK，不在 Fetcher */
    static void diag() throws Exception {
        say("-- diagnostic: raw POST, response headers and streams");
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(CHAT).openConnection();
        c.setConnectTimeout(8000);
        c.setReadTimeout(30000);
        c.setRequestMethod("POST");
        c.setRequestProperty("Content-Type", "application/json");
        c.setDoOutput(true);
        byte[] payload = "{\"model\":\"deepseek-chat\",\"messages\":[{\"role\":\"user\",\"content\":\"OK\"}],\"max_tokens\":1}".getBytes(StandardCharsets.UTF_8);
        try (java.io.OutputStream os = c.getOutputStream()) {
            os.write(payload);
        }
        int status = c.getResponseCode();
        say("   status " + status);
        for (Map.Entry<String, java.util.List<String>> e : c.getHeaderFields().entrySet()) say("   " + e.getKey() + ": " + e.getValue());
        java.io.InputStream es = c.getErrorStream();
        say("   getErrorStream()=" + (es == null ? "null" : read(es) + " bytes"));
        try {
            say("   getInputStream()=" + read(c.getInputStream()) + " bytes");
        } catch (Exception e) {
            say("   getInputStream() threw " + e);
        }
        c.disconnect();
    }

    static int read(java.io.InputStream in) throws Exception {
        try {
            int total = 0, n;
            byte[] buf = new byte[4096];
            while ((n = in.read(buf)) > 0) total += n;
            return total;
        } finally {
            in.close();
        }
    }

    // ---- helpers

    interface Call { Fetcher.Result get() throws Exception; }

    static Fetcher.Result timed(String name, Call c) {
        long t = System.currentTimeMillis();
        try {
            Fetcher.Result r = c.get();
            say("     [" + name + "] " + r.status + " in " + (System.currentTimeMillis() - t) + " ms, " + r.text.length() + " chars");
            if (r.status != 200) say("     upstream said: " + r.text.trim());
            return r;
        } catch (Exception e) {
            say("     [" + name + "] threw " + e + " after " + (System.currentTimeMillis() - t) + " ms");
            return null;
        }
    }

    static boolean is(String query, int status, String text, Map<String, String[]> bodies) {
        Fetcher.Result r = Fetcher.run(query, bodies);
        boolean ok = r.status == status && r.text.equals(text);
        if (!ok) say("     got " + r.status + " " + r.text);
        return ok;
    }

    static void check(String name, boolean ok) { check(name, ok, null); }

    static void check(String name, boolean ok, Fetcher.Result r) {
        if (ok) passes++; else fails++;
        say((ok ? "  ok   " : "  FAIL ") + name + (ok || r == null ? "" : "  (got " + r.status + ")"));
    }

    static String qs(String... kv) throws Exception {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < kv.length; i += 2) {
            if (i > 0) b.append('&');
            b.append(URLEncoder.encode(kv[i], "UTF-8")).append('=').append(URLEncoder.encode(kv[i + 1], "UTF-8"));
        }
        return b.toString();
    }

    /** 新浪 hq 一行里某个代码引号里的内容 */
    static String field(String text, String code) {
        int i = text.indexOf("hq_str_" + code + "=\"");
        if (i < 0) return "";
        int s = i + ("hq_str_" + code + "=\"").length();
        return text.substring(s, text.indexOf('"', s) < 0 ? text.length() : text.indexOf('"', s));
    }

    static int count(String s, String part) {
        int n = 0;
        for (int i = s.indexOf(part); i >= 0; i = s.indexOf(part, i + part.length())) n++;
        return n;
    }

    static void say(String s) {
        System.out.println(s);
        if (log != null) log.println(s);
    }
}
