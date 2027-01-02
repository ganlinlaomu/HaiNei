package app.hainei;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.RemoteViews;

public final class HaiNeiUnreadWidget extends AppWidgetProvider {
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        render(context, manager, ids, HaiNeiUnread.count(context));
    }

    static void refresh(Context context, int count) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        if (manager != null) {
            int[] ids = manager.getAppWidgetIds(new ComponentName(context, HaiNeiUnreadWidget.class));
            render(context, manager, ids, count);
        }
    }

    private static void render(Context context, AppWidgetManager manager, int[] ids, int count) {
        if (ids.length == 0) return;

        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.hainei_unread_widget);
        views.setTextViewText(R.id.unread_label, count > 99 ? "99+" : Integer.toString(count));
        views.setViewVisibility(R.id.unread_label, count > 0 ? View.VISIBLE : View.GONE);
        views.setContentDescription(R.id.unread_root, context.getString(R.string.hainei_unread_count, count));
        Intent open = new Intent(context, MainActivity.class)
            .setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        views.setOnClickPendingIntent(R.id.unread_root, PendingIntent.getActivity(
            context, 3, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        manager.updateAppWidget(ids, views);
    }
}
