const MAX_BUFFER_SIZE = 200;
const MAX_SUBSCRIBERS = 50;

let sequenceId = 0;
const ringBuffer = [];
const subscribers = new Set();

export function publishEvent(type, data = {}) {
  const event = {
    id: ++sequenceId,
    version: 1,
    type: String(type || 'message'),
    timestamp: new Date().toISOString(),
    data,
  };

  ringBuffer.push(event);
  if (ringBuffer.length > MAX_BUFFER_SIZE) {
    ringBuffer.shift();
  }

  for (const listener of subscribers) {
    try {
      listener(event);
    } catch {
      // Aislar errores de clientes SSE individuales
    }
  }

  return event;
}

export function getEventsSince(lastEventId) {
  const since = Number(lastEventId);
  if (!Number.isFinite(since) || since < 0) return [];
  return ringBuffer.filter((ev) => ev.id > since);
}

export function getRecentEvents(limit = 50) {
  const n = Math.min(MAX_BUFFER_SIZE, Math.max(1, Number(limit) || 50));
  return ringBuffer.slice(-n);
}

export function getSubscriberCount() {
  return subscribers.size;
}

export function subscribeEvents(listener) {
  if (subscribers.size >= MAX_SUBSCRIBERS) {
    return null;
  }
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function resetEventBusForTests() {
  sequenceId = 0;
  ringBuffer.length = 0;
  subscribers.clear();
}
