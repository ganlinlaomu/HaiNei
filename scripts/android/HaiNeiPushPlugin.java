package cafe.aso.hainei;

import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "HaiNeiPush")
public class HaiNeiPushPlugin extends Plugin {
    @PluginMethod
    public void start(PluginCall call) {
        String endpoint = call.getString("endpoint", "");
        String token = call.getString("token", "");
        if (!endpoint.matches("android:[0-9a-f]{64}") || !token.matches("[A-Za-z0-9_-]{43}")) {
            call.reject("设备推送授权无效");
            return;
        }
        Context context = getContext();
        context.getSharedPreferences("push", Context.MODE_PRIVATE).edit()
            .putString("endpoint", endpoint).putString("token", token).apply();
        try {
            ContextCompat.startForegroundService(context, new Intent(context, HaiNeiPushService.class));
            call.resolve();
        } catch (RuntimeException e) {
            call.reject("无法启动后台通知，请在前台重新开启推送");
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Context context = getContext();
        var prefs = context.getSharedPreferences("push", Context.MODE_PRIVATE);
        if (call.getString("endpoint", "").equals(prefs.getString("endpoint", ""))) {
            prefs.edit().clear().apply();
            context.stopService(new Intent(context, HaiNeiPushService.class));
        }
        call.resolve();
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if ("cafe.aso.hainei.OPEN_MESSAGES".equals(intent.getAction())) {
            notifyListeners("open", new JSObject(), true);
        }
    }
}
