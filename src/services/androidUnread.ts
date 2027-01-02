type AndroidUnreadPlugin = {
  sync: (options: { scope: string; count?: number }) => Promise<void>;
  requestPin: () => Promise<{ requested: boolean }>;
};

export function androidUnreadPlugin() {
  if (typeof window === "undefined") return undefined;
  return (window as Window & {
    Capacitor?: { Plugins?: { HaiNeiUnread?: AndroidUnreadPlugin } };
  }).Capacitor?.Plugins?.HaiNeiUnread;
}
