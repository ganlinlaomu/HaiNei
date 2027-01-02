#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const androidRoot = path.join(root, "android");
const appRoot = path.join(androidRoot, "app");
const packageDir = path.join(appRoot, "src", "main", "java", "app", "hainei");
const manifestPath = path.join(appRoot, "src", "main", "AndroidManifest.xml");
const gradlePath = path.join(appRoot, "build.gradle");
const filePathsPath = path.join(appRoot, "src", "main", "res", "xml", "hainei_update_paths.xml");
const mainActivityPath = path.join(packageDir, "MainActivity.java");
const pluginPath = path.join(packageDir, "HaiNeiUpdaterPlugin.java");

if (!fs.existsSync(androidRoot)) {
  throw new Error("android project missing; run cap add android first");
}

const versionCode = Number(process.env.HAINEI_VERSION_CODE || "1");
const versionName = process.env.HAINEI_VERSION_NAME || "0.0.0";
const releaseSigning = process.env.HAINEI_ENABLE_RELEASE_SIGNING === "1";

if (!Number.isInteger(versionCode) || versionCode <= 0) {
  throw new Error("HAINEI_VERSION_CODE must be a positive integer");
}

if (releaseSigning) {
  for (const name of [
    "HAINEI_KEYSTORE_FILE",
    "HAINEI_KEYSTORE_PASSWORD",
    "HAINEI_KEY_ALIAS",
    "HAINEI_KEY_PASSWORD",
  ]) {
    if (!process.env[name]) throw new Error(`${name} is required for release signing`);
  }
}

fs.mkdirSync(packageDir, { recursive: true });
fs.mkdirSync(path.dirname(filePathsPath), { recursive: true });

fs.writeFileSync(mainActivityPath, `package app.hainei;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(HaiNeiUpdaterPlugin.class);
        registerPlugin(HaiNeiPushPlugin.class);
        registerPlugin(HaiNeiUnreadPlugin.class);
        registerPlugin(HaiNeiSignerPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onStart() {
        super.onStart();
        HaiNeiUnread.setVisible(true);
    }

    @Override
    public void onStop() {
        HaiNeiUnread.setVisible(false);
        super.onStop();
    }
}
`);

fs.writeFileSync(pluginPath, `package app.hainei;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;

@CapacitorPlugin(name = "HaiNeiUpdater")
public class HaiNeiUpdaterPlugin extends Plugin {
    private static final String RELEASE_PREFIX =
        "https://github.com/ganlinlaomu/HaiNei/releases/download/hainei-android-latest/";
    private static final int MAX_MANIFEST_BYTES = 64 * 1024;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void getCurrentVersion(PluginCall call) {
        try {
            PackageInfo info = getContext().getPackageManager()
                .getPackageInfo(getContext().getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;

            JSObject result = new JSObject();
            result.put("versionCode", versionCode);
            result.put("versionName", info.versionName == null ? "" : info.versionName);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("无法读取当前版本", "VERSION_READ_FAILED", error);
        }
    }

    private static HttpURLConnection openReleaseConnection(String url, int readTimeout) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setInstanceFollowRedirects(true);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(readTimeout);
        connection.setUseCaches(false);
        connection.setRequestProperty("User-Agent", "HaiNei-Android-Updater");
        return connection;
    }

    @PluginMethod
    public void getUpdateManifest(PluginCall call) {
        executor.execute(() -> {
            HttpURLConnection connection = null;
            try {
                connection = openReleaseConnection(RELEASE_PREFIX + "update.json", 15000);
                int status = connection.getResponseCode();
                if (status != HttpURLConnection.HTTP_OK) {
                    call.reject("更新清单请求失败（HTTP " + status + "）", "UPDATE_MANIFEST_HTTP");
                    return;
                }

                ByteArrayOutputStream output = new ByteArrayOutputStream();
                try (InputStream input = connection.getInputStream()) {
                    byte[] buffer = new byte[4096];
                    int length;
                    while ((length = input.read(buffer)) != -1) {
                        if (output.size() + length > MAX_MANIFEST_BYTES) {
                            call.reject("更新清单大小无效", "INVALID_UPDATE_MANIFEST");
                            return;
                        }
                        output.write(buffer, 0, length);
                    }
                }
                call.resolve(new JSObject(new String(output.toByteArray(), StandardCharsets.UTF_8)));
            } catch (SocketTimeoutException error) {
                call.reject("连接 GitHub 检查更新超时", "UPDATE_MANIFEST_TIMEOUT", error);
            } catch (JSONException error) {
                call.reject("更新清单格式无效", "INVALID_UPDATE_MANIFEST", error);
            } catch (IOException error) {
                call.reject("无法连接 GitHub 下载更新清单，请检查网络", "UPDATE_MANIFEST_FAILED", error);
            } finally {
                if (connection != null) connection.disconnect();
            }
        });
    }

    @PluginMethod
    public void installApk(PluginCall call) {
        String url = call.getString("url", "");
        String expectedSha256 = call.getString("sha256", "").toLowerCase(Locale.ROOT);

        if (!url.startsWith(RELEASE_PREFIX)) {
            call.reject("拒绝非官方更新地址", "INVALID_UPDATE_URL");
            return;
        }
        if (!expectedSha256.matches("^[a-f0-9]{64}$")) {
            call.reject("更新校验值无效", "INVALID_UPDATE_HASH");
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && !getContext().getPackageManager().canRequestPackageInstalls()) {
            Intent permissionIntent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + getContext().getPackageName())
            );
            permissionIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(permissionIntent);
            call.reject("请允许海内安装未知来源应用", "INSTALL_PERMISSION_REQUIRED");
            return;
        }

        executor.execute(() -> {
            File updateDir = new File(getContext().getCacheDir(), "updates");
            File apkFile = new File(updateDir, "HaiNei-update.apk");
            HttpURLConnection connection = null;
            try {
                if (!updateDir.exists() && !updateDir.mkdirs()) {
                    throw new IllegalStateException("无法创建更新目录");
                }

                connection = openReleaseConnection(url, 60000);

                int status = connection.getResponseCode();
                if (status < 200 || status >= 300) {
                    throw new IllegalStateException("更新下载失败（HTTP " + status + "）");
                }

                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                try (
                    InputStream raw = new BufferedInputStream(connection.getInputStream());
                    FileOutputStream output = new FileOutputStream(apkFile)
                ) {
                    byte[] buffer = new byte[8192];
                    int count;
                    while ((count = raw.read(buffer)) != -1) {
                        output.write(buffer, 0, count);
                        digest.update(buffer, 0, count);
                    }
                    output.flush();
                }

                String actualSha256 = toHex(digest.digest());
                if (!actualSha256.equalsIgnoreCase(expectedSha256)) {
                    apkFile.delete();
                    throw new SecurityException("更新包 SHA-256 校验失败");
                }

                PackageInfo candidate = getContext().getPackageManager()
                    .getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
                if (candidate == null || !getContext().getPackageName().equals(candidate.packageName)) {
                    throw new SecurityException("更新包的应用 ID 与当前海内不一致");
                }

                getActivity().runOnUiThread(() -> {
                    try {
                        Uri apkUri = FileProvider.getUriForFile(
                            getContext(),
                            getContext().getPackageName() + ".fileprovider",
                            apkFile
                        );
                        Intent installIntent = new Intent(Intent.ACTION_VIEW);
                        installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                        installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        getActivity().startActivity(installIntent);
                        call.resolve();
                    } catch (Exception error) {
                        call.reject("无法打开 Android 安装界面", "INSTALL_INTENT_FAILED", error);
                    }
                });
            } catch (Exception error) {
                if (apkFile.exists()) apkFile.delete();
                call.reject(error.getMessage() == null ? "更新下载失败" : error.getMessage(), "UPDATE_DOWNLOAD_FAILED", error);
            } finally {
                if (connection != null) connection.disconnect();
            }
        });
    }

    private static String toHex(byte[] bytes) {
        StringBuilder builder = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) builder.append(String.format(Locale.ROOT, "%02x", value));
        return builder.toString();
    }
}
`);

fs.writeFileSync(filePathsPath, `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <cache-path name="updates" path="updates/" />
</paths>
`);

const pushOrigin = new URL(process.env.VITE_HAINEI_WORKER_URL || "https://hainei-media.noster.workers.dev");
if (pushOrigin.protocol !== "https:") throw new Error("Push requires HTTPS");
for (const file of [
  "HaiNeiPushPlugin.java",
  "HaiNeiPushService.java",
  "HaiNeiSignerPlugin.java",
  "HaiNeiUnread.java",
  "HaiNeiUnreadPlugin.java",
  "HaiNeiUnreadWidget.java",
]) {
  const java = fs.readFileSync(new URL("./android/" + file, import.meta.url), "utf8");
  fs.writeFileSync(path.join(packageDir, file), java.replace("HAINEI_SOCKET_URL", "wss://" + pushOrigin.host + "/api/push/android"));
}

fs.cpSync(new URL("./android/res/", import.meta.url), path.join(appRoot, "src", "main", "res"), { recursive: true });

let manifest = fs.readFileSync(manifestPath, "utf8");
if (!manifest.includes('android:scheme="nostrsigner"')) {
  const signerQuery = `
        <intent>
            <action android:name="android.intent.action.VIEW" />
            <category android:name="android.intent.category.BROWSABLE" />
            <data android:scheme="nostrsigner" />
        </intent>`;
  manifest = manifest.includes("</queries>")
    ? manifest.replace("</queries>", `${signerQuery}
    </queries>`)
    : manifest.replace("<application", `<queries>${signerQuery}
    </queries>
    <application`);
}
if (!manifest.includes("android.permission.REQUEST_INSTALL_PACKAGES")) {
  manifest = manifest.replace(
    "<application",
    '    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />\n\n    <application'
  );
}
// Sending a location from a chat: the WebView's geolocation prompt
// (Capacitor's WebChromeClient) needs these declared to ask at runtime.
const locationPermissions = ["ACCESS_COARSE_LOCATION", "ACCESS_FINE_LOCATION"];
const pushPermissions = ["POST_NOTIFICATIONS", "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_REMOTE_MESSAGING"];
for (const permission of [...locationPermissions, ...pushPermissions]) {
  if (!manifest.includes(`android.permission.${permission}`)) {
    manifest = manifest.replace(
      "<application",
      `    <uses-permission android:name="android.permission.${permission}" />\n\n    <application`
    );
  }
}
if (!manifest.includes(".fileprovider")) {
  manifest = manifest.replace(
    "</application>",
    `        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="app.hainei.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/hainei_update_paths" />
        </provider>
    </application>`
  );
}
if (!manifest.includes("firebase_messaging_auto_init_enabled")) {
  manifest = manifest.replace("</application>", `
        <meta-data android:name="firebase_messaging_auto_init_enabled" android:value="false" />
        <meta-data android:name="firebase_analytics_collection_enabled" android:value="false" />
    </application>`);
}
if (!manifest.includes(".HaiNeiPushService")) {
  manifest = manifest.replace("</application>", `
        <service android:name=".HaiNeiPushService" android:exported="false" android:foregroundServiceType="remoteMessaging" />
    </application>`);
}
if (!manifest.includes(".HaiNeiUnreadWidget")) {
  manifest = manifest.replace("</application>", `
        <receiver android:name=".HaiNeiUnreadWidget" android:exported="false" android:label="@string/hainei_unread_widget">
            <intent-filter>
                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />
            </intent-filter>
            <meta-data android:name="android.appwidget.provider" android:resource="@xml/hainei_unread_widget" />
        </receiver>
    </application>`);
}
fs.writeFileSync(manifestPath, manifest);

let gradle = fs.readFileSync(gradlePath, "utf8");
gradle = gradle
  .replace(/versionCode\s*=*\s*\d+/, `versionCode = ${versionCode}`)
  .replace(/versionName\s*=*\s*["'][^"']*["']/, `versionName = "${versionName}"`);

if (releaseSigning && !gradle.includes("HAINEI_RELEASE_SIGNING")) {
  const signingBlock = `
    // HAINEI_RELEASE_SIGNING
    signingConfigs {
        release {
            storeFile = file(System.getenv("HAINEI_KEYSTORE_FILE"))
            storePassword = System.getenv("HAINEI_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("HAINEI_KEY_ALIAS")
            keyPassword = System.getenv("HAINEI_KEY_PASSWORD")
        }
    }
`;
  gradle = gradle.replace(/\n\s*buildTypes\s*\{/, `${signingBlock}\n    buildTypes {`);
  gradle = gradle.replace(
    /(buildTypes\s*\{\s*release\s*\{)/,
    '$1\n            signingConfig = signingConfigs.release'
  );
}

if (!gradle.includes("com.squareup.okhttp3:okhttp:")) {
  gradle += '\ndependencies { implementation "com.squareup.okhttp3:okhttp:4.12.0" }\n';
}
fs.writeFileSync(gradlePath, gradle);
console.log(`Android updater patched: versionCode=${versionCode} versionName=${versionName} releaseSigning=${releaseSigning}`);
