export function isNativeAndroidApp(): boolean {
  if (typeof window === "undefined") return false;
  const cap = (window as Window & { Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
  } }).Capacitor;
  return cap?.isNativePlatform?.() === true && cap?.getPlatform?.() === "android";
}

export function isConstrainedAndroidApp(): boolean {
  if (!isNativeAndroidApp() || typeof navigator === "undefined") return false;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (typeof memory === "number" && memory > 0 && memory <= 3) return true;

  // Android 7–11 WebViews may omit the rounded Device Memory hint.
  const { userAgent } = navigator;
  // Android 16+ WebViews can advertise the fixed "Android 10; K" value.
  if (/\bAndroid 10; K\b/i.test(userAgent)) return false;
  const androidVersion = userAgent.match(/\bAndroid (\d+)/i);
  return androidVersion !== null && Number(androidVersion[1]) <= 11;
}
