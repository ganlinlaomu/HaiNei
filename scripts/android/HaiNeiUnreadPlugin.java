package app.hainei;

import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "HaiNeiUnread")
public final class HaiNeiUnreadPlugin extends Plugin {
    @PluginMethod
    public void sync(PluginCall call) {
        String scope = call.getString("scope", "");
        Integer count = call.getInt("count");
        if (!scope.matches("([0-9a-f]{64})?") || (count != null && count < 0)) {
            call.reject("未读数字无效");
            return;
        }
        HaiNeiUnread.sync(getContext(), scope, count);
        call.resolve();
    }

    @PluginMethod
    public void requestPin(PluginCall call) {
        AppWidgetManager manager = AppWidgetManager.getInstance(getContext());
        boolean requested = Build.VERSION.SDK_INT >= 26 && manager != null
            && manager.isRequestPinAppWidgetSupported()
            && manager.requestPinAppWidget(new ComponentName(getContext(), HaiNeiUnreadWidget.class), null, null);
        JSObject result = new JSObject();
        result.put("requested", requested);
        call.resolve(result);
    }
}
