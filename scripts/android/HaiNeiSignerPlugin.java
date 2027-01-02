package app.hainei;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.net.Uri;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

@CapacitorPlugin(name = "HaiNeiSigner")
public final class HaiNeiSignerPlugin extends Plugin {
    private static final String SCHEME = "nostrsigner";
    private static final String CONNECT = "get_public_key";
    private static final String PERMISSIONS =
        "[{\"type\":\"sign_event\"},{\"type\":\"nip44_encrypt\"},{\"type\":\"nip44_decrypt\"}]";
    private final ExecutorService queries = Executors.newFixedThreadPool(2);
    private boolean interactive;
    private boolean resumed;

    @Override protected void handleOnResume() { resumed = true; }
    @Override protected void handleOnPause() { resumed = false; }
    @Override protected void handleOnDestroy() { queries.shutdownNow(); }

    @PluginMethod
    public void connect(PluginCall call) {
        PackageManager manager = getContext().getPackageManager();
        var available = new LinkedHashMap<String, String>();
        for (ResolveInfo info : manager.queryIntentActivities(signerIntent(""), PackageManager.MATCH_DEFAULT_ONLY)) {
            available.putIfAbsent(info.activityInfo.packageName, info.loadLabel(manager).toString());
        }
        if (available.isEmpty()) {
            call.reject("请先安装 Amber 或其他支持 NIP-55 的 Android 签名器", "SIGNER_UNAVAILABLE");
            return;
        }
        List<String> packages = new ArrayList<>(available.keySet());
        getActivity().runOnUiThread(() -> {
            if (!canLaunch(call)) return;
            if (packages.size() == 1) {
                launch(call, CONNECT, packages.get(0), "", "", "");
                return;
            }
            interactive = true;
            new AlertDialog.Builder(getActivity()).setTitle("选择签名器")
                .setItems(available.values().toArray(new String[0]), (dialog, index) -> {
                    interactive = false;
                    launch(call, CONNECT, packages.get(index), "", "", "");
                })
                .setOnCancelListener(dialog -> {
                    interactive = false;
                    call.reject("已取消签名器授权", "SIGNER_CANCELLED");
                }).show();
        });
    }

    @PluginMethod
    public void request(PluginCall call) {
        String type = call.getString("type", "");
        String signer = call.getString("signerPackage", "");
        String account = call.getString("account", "");
        String peer = call.getString("peer", "");
        String payload = call.getString("payload", "");
        boolean signing = "sign_event".equals(type);
        if ((!signing && !"nip44_encrypt".equals(type) && !"nip44_decrypt".equals(type))
            || !signer.matches("[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+")
            || !account.matches("[a-f0-9]{64}") || (!signing && !peer.matches("[a-f0-9]{64}"))) {
            call.reject("签名请求格式无效", "SIGNER_INVALID_REQUEST");
            return;
        }
        if (signerIntent("").setPackage(signer).resolveActivity(getContext().getPackageManager()) == null) {
            call.reject("本机签名器不可用，请检查是否仍已安装", "SIGNER_UNAVAILABLE");
            return;
        }

        queries.execute(() -> {
            Uri uri = Uri.parse("content://" + signer + "." + type.toUpperCase(Locale.ROOT));
            try (Cursor cursor = getContext().getContentResolver().query(uri, new String[]{payload, peer, account}, null, null, null)) {
                if (cursor != null && cursor.getColumnIndex("rejected") >= 0) {
                    call.reject("签名器拒绝了此次请求", "SIGNER_REJECTED");
                    return;
                }
                if (cursor != null && cursor.moveToFirst()) {
                    String result = column(cursor, "result");
                    String event = column(cursor, "event");
                    if (result != null || event != null) {
                        call.resolve(result(result, event, signer));
                        return;
                    }
                }
            } catch (RuntimeException error) {
                // A signer without a provider can still approve the request through its activity.
            }
            if (Boolean.FALSE.equals(call.getBoolean("interactive", true))) {
                call.reject("请在签名器中允许海内在后台执行加解密", "SIGNER_PERMISSION_REQUIRED");
                return;
            }
            getActivity().runOnUiThread(() -> launch(call, type, signer, payload, account, peer));
        });
    }

    private static Intent signerIntent(String payload) {
        // NIP-55 sends the literal payload when the operation is in Intent extras.
        // Amber parses this form directly; Uri.fromParts percent-encodes its contents.
        return new Intent(Intent.ACTION_VIEW, Uri.parse(SCHEME + ":" + payload));
    }

    private boolean canLaunch(PluginCall call) {
        if (interactive || !resumed || getActivity().isFinishing()) {
            call.reject("请在海内前台完成签名器授权后重试", "SIGNER_INTERACTION_REQUIRED");
            return false;
        }
        return true;
    }

    private void launch(PluginCall call, String type, String signer, String payload, String account, String peer) {
        if (!canLaunch(call)) return;
        try {
            Intent intent = signerIntent(payload).setPackage(signer).putExtra("type", type);
            if (CONNECT.equals(type)) intent.putExtra("permissions", PERMISSIONS);
            else intent.putExtra("current_user", account).putExtra("pubkey", peer);
            call.getData().put("launchedSigner", signer);
            interactive = true;
            startActivityForResult(call, intent, "signerResult");
        } catch (RuntimeException error) {
            interactive = false;
            call.reject("无法打开 Android 签名器", "SIGNER_UNAVAILABLE", error);
        }
    }

    @ActivityCallback
    private void signerResult(PluginCall call, ActivityResult activityResult) {
        interactive = false;
        if (call == null) return;
        Intent data = activityResult.getData();
        if (activityResult.getResultCode() != Activity.RESULT_OK || data == null) {
            call.reject("签名器未完成授权", "SIGNER_CANCELLED");
            return;
        }
        String signer = call.getString("launchedSigner", "");
        String returnedPackage = data.getStringExtra("package");
        if (data.getBooleanExtra("rejected", false)) {
            call.reject("签名器拒绝了此次请求", "SIGNER_REJECTED");
        } else if (returnedPackage != null && !signer.equals(returnedPackage)) {
            call.reject("签名器返回的应用标识不一致", "SIGNER_INVALID_RESULT");
        } else {
            String value = data.getStringExtra("result");
            String event = data.getStringExtra("event");
            if (value == null && event == null) call.reject("签名器未返回有效结果", "SIGNER_INVALID_RESULT");
            else call.resolve(result(value, event, signer));
        }
    }

    private static String column(Cursor cursor, String name) {
        int index = cursor.getColumnIndex(name);
        return index >= 0 ? cursor.getString(index) : null;
    }

    private static JSObject result(String value, String event, String signer) {
        JSObject response = new JSObject();
        response.put("result", value);
        response.put("event", event);
        response.put("signerPackage", signer);
        return response;
    }
}
