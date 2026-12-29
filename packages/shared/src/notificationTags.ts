const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

// Shared by the web app's own notifications and the server's web push, so one replaces the other.

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: string, threadId: string): string {
  return hashNotificationTag(`${environmentId}:${threadId}`);
}

export function channelNotificationTag(environmentId: string, channelId: string): string {
  return hashNotificationTag(`channel:${environmentId}:${channelId}`);
}

function hashNotificationTag(key: string): string {
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}
