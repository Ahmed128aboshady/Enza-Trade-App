package com.enzatrade.operations;

import android.app.Activity;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Direct Android -> Odoo JSON-RPC bridge for real-time archive/unarchive and product edits. */
public class OdooBridge {
    private final Activity activity;
    private final WebView webView;
    private volatile Integer cachedUid = null;

    public OdooBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
    }

    @JavascriptInterface
    public boolean isConfigured() {
        return !BuildConfig.ODOO_URL.isEmpty()
                && !BuildConfig.ODOO_DB.isEmpty()
                && !BuildConfig.ODOO_EMAIL.isEmpty()
                && !BuildConfig.ODOO_PASSWORD.isEmpty();
    }

    @JavascriptInterface
    public void setProductArchive(final String odooVariantId, final boolean archived, final String sbVariantId, final String callbackId) {
        new Thread(() -> {
            try {
                if (!isConfigured()) {
                    emitCallback(callbackId, false, "إعدادات Odoo غير مكتملة في التطبيق");
                    return;
                }
                long recId = Long.parseLong(odooVariantId.trim());
                int uid = authenticate();

                JSONObject ctx = new JSONObject();
                ctx.put("active_test", false);
                JSONObject kwargs = new JSONObject();
                kwargs.put("context", ctx);

                // 1. Read product.product to get its product_tmpl_id
                long tmplId = -1;
                try {
                    JSONArray readIds = new JSONArray().put(recId);
                    JSONArray readFields = new JSONArray().put("id").put("product_tmpl_id");
                    JSONArray readArgs = new JSONArray().put(readIds).put(readFields);
                    JSONArray rpcRead = buildExecArgs(uid, "product.product", "read", readArgs, kwargs);
                    Object readRes = callJsonRpc("object", "execute_kw", rpcRead);
                    if (readRes instanceof JSONArray && ((JSONArray) readRes).length() > 0) {
                        JSONObject row = ((JSONArray) readRes).getJSONObject(0);
                        JSONArray tmplArr = row.optJSONArray("product_tmpl_id");
                        if (tmplArr != null && tmplArr.length() > 0) tmplId = tmplArr.getLong(0);
                    }
                } catch (Exception ignored) {}

                // 2. Archive or unarchive the exact product.product variant on Odoo
                JSONObject values = new JSONObject();
                values.put("active", !archived);
                JSONArray writeArgs = new JSONArray().put(new JSONArray().put(recId)).put(values);
                callJsonRpc("object", "execute_kw", buildExecArgs(uid, "product.product", "write", writeArgs, kwargs));

                // 3. Also sync product.template visibility if single-variant (or ensure template active when unarchiving)
                if (tmplId > 0) {
                    try {
                        JSONArray tReadArgs = new JSONArray()
                                .put(new JSONArray().put(tmplId))
                                .put(new JSONArray().put("id").put("product_variant_count"));
                        Object tRes = callJsonRpc("object", "execute_kw", buildExecArgs(uid, "product.template", "read", tReadArgs, kwargs));
                        int varCount = 2;
                        if (tRes instanceof JSONArray && ((JSONArray) tRes).length() > 0) {
                            varCount = ((JSONArray) tRes).getJSONObject(0).optInt("product_variant_count", 2);
                        }
                        if (varCount <= 1) {
                            JSONObject tVals = new JSONObject();
                            tVals.put("active", !archived);
                            tVals.put("is_published", !archived);
                            JSONArray tWriteArgs = new JSONArray().put(new JSONArray().put(tmplId)).put(tVals);
                            callJsonRpc("object", "execute_kw", buildExecArgs(uid, "product.template", "write", tWriteArgs, kwargs));
                        } else if (!archived) {
                            JSONObject tVals = new JSONObject();
                            tVals.put("active", true);
                            tVals.put("is_published", true);
                            JSONArray tWriteArgs = new JSONArray().put(new JSONArray().put(tmplId)).put(tVals);
                            callJsonRpc("object", "execute_kw", buildExecArgs(uid, "product.template", "write", tWriteArgs, kwargs));
                        }
                    } catch (Exception ignored) {}
                }

                emitCallback(callbackId, true, archived ? "تمت الأرشفة على Odoo والموقع بنجاح" : "تم إلغاء الأرشفة وإعادة النشر على Odoo بنجاح");
            } catch (Exception e) {
                cachedUid = null;
                emitCallback(callbackId, false, e.getMessage() != null ? e.getMessage() : "تعذر الاتصال بـ Odoo");
            }
        }).start();
    }

    @JavascriptInterface
    public void updateProduct(final String odooVariantId, final String jsonPayload, final String callbackId) {
        new Thread(() -> {
            try {
                if (!isConfigured()) {
                    emitCallback(callbackId, false, "إعدادات Odoo غير مكتملة في التطبيق");
                    return;
                }
                long recId = Long.parseLong(odooVariantId.trim());
                JSONObject input = new JSONObject(jsonPayload);
                JSONObject values = new JSONObject();
                if (input.has("active")) values.put("active", input.getBoolean("active"));
                if (input.has("is_published")) values.put("is_published", input.getBoolean("is_published"));
                if (input.has("list_price") && !input.isNull("list_price")) {
                    values.put("list_price", input.getDouble("list_price"));
                }
                if (input.has("barcode") && !input.isNull("barcode")) {
                    String bc = input.optString("barcode", "").trim();
                    if (!bc.isEmpty()) values.put("barcode", bc);
                }
                if (values.length() == 0) {
                    emitCallback(callbackId, true, "لا توجد تعديلات لإرسالها");
                    return;
                }

                int uid = authenticate();
                JSONObject ctx = new JSONObject();
                ctx.put("active_test", false);
                JSONObject kwargs = new JSONObject();
                kwargs.put("context", ctx);

                JSONArray writeArgs = new JSONArray().put(new JSONArray().put(recId)).put(values);
                callJsonRpc("object", "execute_kw", buildExecArgs(uid, "product.product", "write", writeArgs, kwargs));

                emitCallback(callbackId, true, "تمت مزامنة التعديل مع Odoo بنجاح");
            } catch (Exception e) {
                cachedUid = null;
                emitCallback(callbackId, false, e.getMessage() != null ? e.getMessage() : "تعذر مزامنة التعديل مع Odoo");
            }
        }).start();
    }

    private JSONArray buildExecArgs(int uid, String model, String method, JSONArray methodArgs, JSONObject kwargs) {
        JSONArray rpcArgs = new JSONArray();
        rpcArgs.put(BuildConfig.ODOO_DB);
        rpcArgs.put(uid);
        rpcArgs.put(BuildConfig.ODOO_PASSWORD);
        rpcArgs.put(model);
        rpcArgs.put(method);
        rpcArgs.put(methodArgs);
        rpcArgs.put(kwargs);
        return rpcArgs;
    }

    private int authenticate() throws Exception {
        if (cachedUid != null) return cachedUid;
        JSONArray args = new JSONArray();
        args.put(BuildConfig.ODOO_DB);
        args.put(BuildConfig.ODOO_EMAIL);
        args.put(BuildConfig.ODOO_PASSWORD);
        args.put(new JSONObject());
        Object result = callJsonRpc("common", "authenticate", args);
        if (result instanceof Number && ((Number) result).intValue() > 0) {
            cachedUid = ((Number) result).intValue();
            return cachedUid;
        }
        throw new Exception("فشل تسجيل الدخول في Odoo");
    }

    private Object callJsonRpc(String service, String method, JSONArray args) throws Exception {
        String base = BuildConfig.ODOO_URL.replaceAll("/+$", "");
        HttpURLConnection conn = (HttpURLConnection) new URL(base + "/jsonrpc").openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(12000);
        conn.setReadTimeout(15000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");

        JSONObject params = new JSONObject();
        params.put("service", service);
        params.put("method", method);
        params.put("args", args);

        JSONObject payload = new JSONObject();
        payload.put("jsonrpc", "2.0");
        payload.put("method", "call");
        payload.put("params", params);
        payload.put("id", (int) (System.currentTimeMillis() % 100000));

        byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(bytes);
        }

        int code = conn.getResponseCode();
        BufferedReader br = new BufferedReader(new InputStreamReader(
                code >= 400 ? conn.getErrorStream() : conn.getInputStream(), StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = br.readLine()) != null) sb.append(line);
        br.close();

        if (code >= 400) throw new Exception("Odoo HTTP " + code);
        JSONObject resp = new JSONObject(sb.toString());
        if (resp.has("error") && !resp.isNull("error")) {
            JSONObject err = resp.getJSONObject("error");
            String msg = err.optJSONObject("data") != null
                    ? err.getJSONObject("data").optString("message", err.optString("message", "Odoo Error"))
                    : err.optString("message", "Odoo Error");
            throw new Exception(msg);
        }
        return resp.opt("result");
    }

    private void emitCallback(String callbackId, boolean ok, String message) {
        if (callbackId == null || callbackId.isEmpty() || webView == null) return;
        String safeId = JSONObject.quote(callbackId);
        String safeMsg = JSONObject.quote(message != null ? message : "");
        String js = "window.__enzaOdooCallback && window.__enzaOdooCallback(" + safeId + "," + ok + "," + safeMsg + ");";
        activity.runOnUiThread(() -> webView.evaluateJavascript(js, null));
    }
}
