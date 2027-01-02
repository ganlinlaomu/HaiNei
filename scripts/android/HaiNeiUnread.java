package app.hainei;

import android.content.Context;
import android.content.SharedPreferences;

/** Keeps the last app count and advances it when the WebView is in the background. */
final class HaiNeiUnread {
    private static boolean visible;

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("unread", Context.MODE_PRIVATE);
    }

    static synchronized int count(Context context) {
        return prefs(context).getInt("count", 0);
    }

    static synchronized void setVisible(boolean value) {
        visible = value;
    }

    static synchronized int incoming(Context context) {
        SharedPreferences state = prefs(context);
        int count = state.getInt("count", 0);
        // Foreground pushes include tests, and the app counts messages when it opens them.
        if (visible || state.getString("scope", "").isEmpty() || count == Integer.MAX_VALUE) return count;
        save(context, state.getString("scope", ""), count + 1);
        return count + 1;
    }

    static synchronized void sync(Context context, String scope, Integer appCount) {
        SharedPreferences state = prefs(context);
        String previousScope = state.getString("scope", "");
        int previousCount = state.getInt("count", 0);
        if (scope.isEmpty() || (appCount == null && !scope.equals(previousScope))) {
            save(context, scope, 0);
        } else if (appCount != null) {
            // A delayed WebView update must not erase a newer background push.
            int count = visible || !scope.equals(previousScope) ? appCount : Math.max(appCount, previousCount);
            save(context, scope, count);
        }
    }

    private static void save(Context context, String scope, int count) {
        SharedPreferences state = prefs(context);
        if (state.getInt("count", 0) != count || !scope.equals(state.getString("scope", ""))) {
            state.edit().putString("scope", scope).putInt("count", count).apply();
            HaiNeiUnreadWidget.refresh(context, count);
        }
    }
}
