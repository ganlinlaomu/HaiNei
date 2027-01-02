import { useFriendshipsStore } from "@/stores/friendships";
import { withTimeout } from "@/utils/withTimeout";

export async function loadPushSenders(account: string, ensureCurrent: () => void) {
  const friendships = useFriendshipsStore();
  const ready = await withTimeout(friendships.ensureLoaded(account), 10_000, "读取好友推送权限超时，请重试");
  ensureCurrent();
  if (!ready) throw new Error("无法读取当前账号的好友推送权限，请重试");
  return friendships.records.filter(record => record.state === "accepted").map(record => record.peerPubkey);
}
