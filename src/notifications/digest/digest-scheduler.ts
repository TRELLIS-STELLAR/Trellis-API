export interface QuietHours {
  /** Start hour (0-23), inclusive. */
  startHour: number;
  /** End hour (0-23), exclusive. May be earlier than start for overnight windows. */
  endHour: number;
}

export interface PendingNotification {
  id: string;
  userId: string;
  createdAt: number;
}

export interface DigestBatch {
  userId: string;
  notificationIds: string[];
}

export function isQuietHour(hour: number, quiet?: QuietHours): boolean {
  if (!quiet || quiet.startHour === quiet.endHour) return false;
  return quiet.startHour < quiet.endHour
    ? hour >= quiet.startHour && hour < quiet.endHour
    : hour >= quiet.startHour || hour < quiet.endHour;
}

/**
 * Groups pending notifications into one digest per user. Users inside their
 * quiet hours are skipped and stay pending for the next run.
 */
export function buildDigests(
  pending: PendingNotification[],
  quietByUser: Map<string, QuietHours>,
  hourOfDayFor: (userId: string) => number,
  maxPerDigest = 20,
): DigestBatch[] {
  const byUser = new Map<string, string[]>();
  for (const n of [...pending].sort((a, b) => a.createdAt - b.createdAt)) {
    if (isQuietHour(hourOfDayFor(n.userId), quietByUser.get(n.userId))) continue;
    const ids = byUser.get(n.userId) ?? [];
    if (ids.length < maxPerDigest) ids.push(n.id);
    byUser.set(n.userId, ids);
  }
  return [...byUser].map(([userId, notificationIds]) => ({ userId, notificationIds }));
}
