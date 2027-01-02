package app.hainei;

import android.app.*;
import android.content.Intent;
import android.os.*;
import androidx.core.app.NotificationCompat;
import java.util.concurrent.TimeUnit;
import okhttp3.*;

public class HaiNeiPushService extends Service {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final OkHttpClient client = new OkHttpClient.Builder()
        .pingInterval(45, TimeUnit.SECONDS).followRedirects(false).build();
    private NotificationManager manager;
    private WebSocket current;
    private String activeToken;
    private int delay = 2;
    private boolean stopped;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel("hainei_connection", "后台连接", NotificationManager.IMPORTANCE_LOW));
        }
        startForeground(100, status("正在连接后台推送…"));
    }

    private NotificationCompat.Builder notification(String channel, String body, boolean openMessages) {
        Intent intent = new Intent(this, MainActivity.class);
        if (openMessages) intent.setAction("app.hainei.OPEN_MESSAGES");
        PendingIntent tap = PendingIntent.getActivity(this, openMessages ? 1 : 0, intent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, channel)
            .setSmallIcon(android.R.drawable.stat_notify_chat).setContentTitle("海内")
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setContentText(body).setContentIntent(tap);
    }

    private Notification status(String text) {
        return notification("hainei_connection", text, false).setOngoing(true)
            .setOnlyAlertOnce(true).setPriority(NotificationCompat.PRIORITY_LOW).build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        var prefs = getSharedPreferences("push", MODE_PRIVATE);
        if (current == null || !prefs.getString("token", "").equals(activeToken)) connect();
        return START_STICKY;
    }

    private void connect() {
        if (stopped) return;
        main.removeCallbacksAndMessages(null);
        if (current != null) current.cancel();
        var prefs = getSharedPreferences("push", MODE_PRIVATE);
        activeToken = prefs.getString("token", "");
        if (activeToken.isEmpty()) { stopSelf(); return; }
        Request request = new Request.Builder().url("HAINEI_SOCKET_URL")
            .header("Authorization", "Bearer " + activeToken)
            .header("X-Device", prefs.getString("endpoint", "")).build();
        current = client.newWebSocket(request, new WebSocketListener() {
            @Override public void onOpen(WebSocket socket, Response response) {
                main.post(() -> {
                    if (socket != current) return;
                    delay = 2;
                    manager.notify(100, status("后台推送已连接"));
                });
            }
            @Override public void onMessage(WebSocket socket, String type) {
                main.post(() -> {
                    if (socket != current || !manager.areNotificationsEnabled()) return;
                    boolean call = type.equals("call");
                    if (!call && !type.equals("message")) return;
                    NotificationCompat.Builder alert = notification("hainei_" + type,
                        call ? "你有一个语音来电" : "你有新的私信消息", true)
                        .setAutoCancel(true).setPriority(NotificationCompat.PRIORITY_HIGH)
                        .setDefaults(Notification.DEFAULT_ALL).setTimeoutAfter(call ? 30000 : 0);
                    int count = call ? 0 : HaiNeiUnread.incoming(HaiNeiPushService.this);
                    if (count > 0) {
                        alert.setNumber(count).setSubText(getString(R.string.hainei_unread_label, count));
                    }
                    manager.notify(call ? 102 : 101, alert.build());
                });
            }
            @Override public void onFailure(WebSocket socket, Throwable error, Response response) {
                main.post(() -> {
                    if (current != socket) return;
                    if (response != null && response.code() == 401) { stopSelf(); return; }
                    retry(socket);
                });
            }
            @Override public void onClosing(WebSocket socket, int code, String reason) {
                socket.close(1000, null);
                main.post(() -> retry(socket));
            }
        });
    }

    private void retry(WebSocket socket) {
        if (socket != current || stopped) return;
        current = null;
        manager.notify(100, status("后台推送已断开，正在重连…"));
        main.postDelayed(this::connect, delay * 1000L);
        delay = Math.min(60, delay * 2);
    }

    @Override public void onDestroy() {
        stopped = true;
        main.removeCallbacksAndMessages(null);
        if (current != null) current.cancel();
        current = null;
        manager.cancel(101);
        manager.cancel(102);
        super.onDestroy();
    }
}
