export const STEER_METADATA = "opencode-agy-acp.steer";
const MAX_STEER_DELIVERIES = 500;

export interface SteerDelivery {
  state: "pending" | "delivered" | "failed";
}

function setBoundedDelivery(
  deliveries: Map<string, SteerDelivery>,
  id: string,
  delivery: SteerDelivery,
): void {
  if (deliveries.has(id)) {
    deliveries.delete(id);
  } else if (deliveries.size >= MAX_STEER_DELIVERIES) {
    for (const [key, entry] of deliveries.entries()) {
      if (entry.state !== "pending") {
        deliveries.delete(key);
        break;
      }
    }
    if (deliveries.size >= MAX_STEER_DELIVERIES) {
      const oldest = deliveries.keys().next().value;
      if (oldest) deliveries.delete(oldest);
    }
  }
  deliveries.set(id, delivery);
}

/** Admission never awaits the turn response; retries of delivered/pending steer cannot dispatch twice, while failed steers may retry. */
export function dispatchSteer(
  id: string,
  deliveries: Map<string, SteerDelivery>,
  tag: () => void,
  send: () => Promise<void> | undefined,
  onFailure: (error: unknown) => void,
): void {
  const existing = deliveries.get(id);
  if (existing && existing.state !== "failed") return;
  const delivery: SteerDelivery = { state: "pending" };
  setBoundedDelivery(deliveries, id, delivery);
  tag();
  try {
    const response = send();
    if (!response) {
      delivery.state = "failed";
      return;
    }
    void response.then(
      () => {
        if (delivery.state === "pending") delivery.state = "delivered";
      },
      (error) => {
        if (delivery.state === "pending") {
          delivery.state = "failed";
          onFailure(error);
        }
      },
    );
  } catch (error) {
    delivery.state = "failed";
    onFailure(error);
  }
}

/** A delivered user remains a turn boundary so older user text cannot be replayed. */
export function maskDeliveredSteers<T extends {
  role: string;
  metadata?: Record<string, unknown>;
}>(messages: T[], deliveries: Map<string, SteerDelivery>): T[] {
  let lastAssistant = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "assistant") lastAssistant = i;
  }
  const deliveryFor = (message: T): SteerDelivery | undefined => {
    const id = message.metadata?.[STEER_METADATA];
    return message.role === "user" && typeof id === "string" ? deliveries.get(id) : undefined;
  };
  const tail = messages.slice(lastAssistant + 1);
  if (!tail.some((m) => {
    const delivery = deliveryFor(m);
    return delivery && delivery.state !== "failed";
  })) return messages;
  const result = messages.slice(0, lastAssistant + 1);
  let boundary = lastAssistant >= 0;
  for (const message of tail) {
    const delivery = deliveryFor(message);
    if (!boundary && delivery) {
      // One boundary before all steers, not one per message: a later successful
      // steer must not hide an earlier failed steer that still needs replay.
      result.push({ ...message, role: "assistant", content: [] });
      boundary = true;
    }
    if (!delivery || delivery.state === "failed") result.push(message);
  }
  return result;
}

/** Converge unconfirmed pending steers to failed when a turn ends or cancels so they are not swallowed next turn. */
export function failPendingSteers(
  deliveries: Map<string, SteerDelivery>,
  sessionID?: string,
): number {
  let count = 0;
  const prefix = sessionID ? `${sessionID}:` : undefined;
  for (const [key, entry] of deliveries.entries()) {
    if (prefix && !key.startsWith(prefix)) continue;
    if (entry.state === "pending") {
      entry.state = "failed";
      count += 1;
    }
  }
  return count;
}
