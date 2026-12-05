import com.shzd.app.Fetcher;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 在电脑上把手机外壳「演」一遍的小服务器：页面还是 assets/ 里那一份，/proxy 走的是安装包里那份 Fetcher，
 * /__put 顶替原生桥 SzdNative.put(id, body, auth)。和真机只差 WebView 那几行胶水
 * （shouldInterceptRequest、addJavascriptInterface）。用法（android 目录）：test_java.bat sim [端口，默认 8392]
 *
 * 浏览器打开后要补上桥（真机上是外壳自己注入的），在内置浏览器里执行一次，刷新页面后要再来一次：
 *   window.SzdNative = { put: (id, body, auth) => fetch("/__put?id=" + id, { method: "PUT", body: auth + "\n" + body }), keepOn() {} };
 * /devkey 把电脑版 config.json 里的 DeepSeek Key 交给页面（只在这个调试服务器里有，安装包里没有）。
 * 手动启动、Ctrl+C 停止，不注册任何自启。
 */
public class ShellSim {
    private static final Path ASSETS = Paths.get("app", "src", "main", "assets").toAbsolutePath().normalize();
    private static final Path CONFIG = Paths.get("..", "config.json").toAbsolutePath().normalize();
    /** 顶替原生桥里的 bodies：bid → [正文, Authorization] */
    private static final Map<String, String[]> BODIES = new ConcurrentHashMap<>();

    public static void main(String[] args) throws Exception {
        int port = args.length > 0 ? Integer.parseInt(args[0]) : 8392;
        HttpServer srv = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        srv.createContext("/", ShellSim::handle);
        srv.setExecutor(Executors.newCachedThreadPool());
        srv.start();
        System.out.println("ShellSim (real Fetcher + real page) http://127.0.0.1:" + port + "/   Ctrl+C to stop");
    }

    private static void handle(HttpExchange x) throws IOException {
        String path = x.getRequestURI().getPath();
        String query = x.getRequestURI().getRawQuery();
        try {
            if ("/proxy".equals(path)) {
                long t = System.currentTimeMillis();
                Fetcher.Result r = Fetcher.run(query, BODIES);
                String u = Fetcher.parseQuery(query).get("u");
                System.out.println("[proxy] " + r.status + " " + (System.currentTimeMillis() - t) + "ms " + u);
                send(x, r.status, r.text.getBytes(StandardCharsets.UTF_8), "text/plain; charset=utf-8");
            } else if ("/__put".equals(path)) {
                // PUT 的正文两行：第一行 Authorization，其余是请求体（里面是 JSON，不会有真的换行）
                String id = param(query, "id");
                String raw = new String(readAll(x.getRequestBody()), StandardCharsets.UTF_8);
                int nl = raw.indexOf('\n');
                String auth = nl < 0 ? "" : raw.substring(0, nl);
                String body = nl < 0 ? "" : raw.substring(nl + 1);
                if (!id.isEmpty() && !body.isEmpty()) BODIES.put(id, new String[] {body, auth});
                System.out.println("[put] id=" + id + " body=" + body.length() + " chars, auth " + (auth.isEmpty() ? "none" : "present"));
                send(x, 204, new byte[0], "text/plain");
            } else if ("/devkey".equals(path)) {
                send(x, 200, ("{\"key\":\"" + deepseekKey() + "\"}").getBytes(StandardCharsets.UTF_8), "application/json; charset=utf-8");
            } else {
                asset(x, path);
            }
        } catch (Exception e) {
            e.printStackTrace();
            send(x, 500, "error".getBytes(StandardCharsets.UTF_8), "text/plain; charset=utf-8");
        } finally {
            x.close();
        }
    }

    private static void asset(HttpExchange x, String path) throws IOException {
        String rel = path.equals("/") ? "index.html" : path.substring(1);
        Path p = ASSETS.resolve(rel).normalize();
        if (!p.startsWith(ASSETS) || !Files.isRegularFile(p)) {
            send(x, 404, "not found".getBytes(StandardCharsets.UTF_8), "text/plain; charset=utf-8");
            return;
        }
        String name = p.getFileName().toString();
        String type = name.endsWith(".html") ? "text/html; charset=utf-8"
                : name.endsWith(".js") ? "application/javascript; charset=utf-8"
                : name.endsWith(".css") ? "text/css; charset=utf-8"
                : name.endsWith(".json") ? "application/json; charset=utf-8"
                : name.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
        send(x, 200, Files.readAllBytes(p), type);
    }

    private static void send(HttpExchange x, int status, byte[] body, String type) throws IOException {
        x.getResponseHeaders().set("Content-Type", type);
        x.getResponseHeaders().set("Cache-Control", "no-store");
        x.sendResponseHeaders(status, body.length == 0 ? -1 : body.length);
        if (body.length > 0) {
            try (OutputStream os = x.getResponseBody()) {
                os.write(body);
            }
        }
    }

    private static String deepseekKey() throws IOException {
        if (!Files.isRegularFile(CONFIG)) return "";
        Matcher m = Pattern.compile("\"deepseek\"\\s*:\\s*\"([^\"]*)\"").matcher(new String(Files.readAllBytes(CONFIG), StandardCharsets.UTF_8));
        return m.find() ? m.group(1) : "";
    }

    private static String param(String query, String name) {
        if (query == null) return "";
        for (String part : query.split("&")) {
            int i = part.indexOf('=');
            if (i > 0 && part.substring(0, i).equals(name)) {
                try {
                    return URLDecoder.decode(part.substring(i + 1), "UTF-8");
                } catch (java.io.IOException | IllegalArgumentException e) {
                    return "";
                }
            }
        }
        return "";
    }

    private static byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        return bos.toByteArray();
    }
}
