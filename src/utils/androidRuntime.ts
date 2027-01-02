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
  const androidVersion = navigator.userAgent.match(/\bAndroid (\d+)/i);
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  // Android 7–11 WebViews may omit the rounded Device Memory hint.
  return (androidVersion !== null && Number(androidVersion[1]) <= 11)
    || (typeof memory === "number" && memory > 0 && memory <= 3);
}
