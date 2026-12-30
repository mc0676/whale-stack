export function mergeEvents(events) {
  const first = events[0];
  const last = events[events.length - 1];
  const message = [];
  const raws = [];
  for (const ev of events) {
    if (Array.isArray(ev.message)) message.push(...ev.message);
    else if (typeof ev.message === 'string' && ev.message !== '') {
      message.push({ type: 'text', data: { text: ev.message } });
    }
    raws.push(typeof ev.raw_message === 'string' ? ev.raw_message : '');
  }
  return {
    ...first,
    message,
    raw_message: raws.filter(Boolean).join('\n'),
    message_id: last.message_id,
    time: last.time,
  };
}

export class InboundQueue {
  constructor(opts = {}) {
    this.initialDelayMs = opts.initialDelayMs ?? 8_000;
    this.extendMs = opts.extendMs ?? 3_000;
    this.capMs = opts.capMs ?? 15_000;
    this.maxWaitMs = opts.maxWaitMs ?? 30_000;
    this.maxPending = opts.maxPending ?? 50;
    this.onDeliver = opts.onDeliver;
    this.onWarn = opts.onWarn ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.slots = new Map();
    this.chains = new Map();
    this.inFlightByChat = new Map();
    this.pending = 0;
  }

  /**
   * Enqueue an item:
   * - bypassMerge: slash commands deliver immediately into per-chat serial chain
   * - isTrigger: starts or extends countdown (initial -> +extend, capped at capMs, total capped at maxWaitMs)
   * - non-trigger when no active slot: delivers immediately (won't hold background chatter)
   * - non-trigger when slot active: joins slot without extending timer
   */
  push(chatId, item, { isTrigger = true, bypassMerge = false } = {}) {
    if (bypassMerge) {
      return this.enqueue(chatId, () => this.onDeliver(item, { mergedCount: 1, queueWaitMs: 0 }));
    }

    let slot = this.slots.get(chatId);
    if (!slot && !isTrigger) {
      return this.enqueue(chatId, () => this.onDeliver(item, { mergedCount: 1, queueWaitMs: 0 }));
    }

    const nowTs = this.now();
    if (!slot) {
      slot = { items: [], waiters: [], timer: null, firstAt: nowTs, deadline: undefined };
      this.slots.set(chatId, slot);
    }

    slot.items.push(item);
    const done = new Promise((resolve) => slot.waiters.push(resolve));

    if (!isTrigger) return done;

    if (slot.timer !== null) clearTimeout(slot.timer);
    const elapsed = nowTs - slot.firstAt;
    const remaining = slot.deadline === undefined
      ? this.initialDelayMs
      : Math.min(this.capMs, Math.max(0, slot.deadline - nowTs) + this.extendMs);
    const wait = Math.max(0, Math.min(remaining, this.maxWaitMs - elapsed));
    slot.deadline = nowTs + wait;
    slot.timer = setTimeout(() => this.flush(chatId), wait);
    return done;
  }

  enqueue(chatId, fn) {
    if (this.pending >= this.maxPending) {
      this.onWarn(`inbound queue full (${this.maxPending}), dropped item for ${chatId}`);
      return Promise.resolve();
    }
    this.pending += 1;
    this.inFlightByChat.set(chatId, (this.inFlightByChat.get(chatId) ?? 0) + 1);
    const prev = this.chains.get(chatId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(fn)
      .catch((err) => {
        this.onWarn(`inbound deliver error (${chatId}): ${err?.message ?? err}`);
      })
      .finally(() => {
        this.pending = Math.max(0, this.pending - 1);
        const left = (this.inFlightByChat.get(chatId) ?? 1) - 1;
        if (left <= 0) this.inFlightByChat.delete(chatId);
        else this.inFlightByChat.set(chatId, left);
        if (this.chains.get(chatId) === next) this.chains.delete(chatId);
      });
    this.chains.set(chatId, next);
    return next;
  }

  flush(chatId) {
    const slot = this.slots.get(chatId);
    if (!slot) return;
    this.slots.delete(chatId);
    if (slot.timer !== null) clearTimeout(slot.timer);

    const queueWaitMs = Math.max(0, this.now() - slot.firstAt);
    const byUser = new Map();
    for (const item of slot.items) {
      const uid = String(item.event?.user_id ?? '');
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push(item);
    }

    const batches = [];
    for (const list of byUser.values()) {
      const mergedEvent = list.length === 1 ? list[0].event : mergeEvents(list.map((x) => x.event));
      // Keep highest-priority metadata from the batch (prefer triggered item)
      const winner = list.findLast((x) => x.meta?.triggered) ?? list[list.length - 1];
      // Preserve the last event/trace anchor, but don't let a later random poke
      // demote a direct request from this sender to optional conversation.
      const priority = list.findLast(x => x.meta?.triggered && ['at','reply_bot'].includes(x.meta.triggerReason))
        ?? list.findLast(x => x.meta?.triggered && x.meta.triggerReason?.startsWith('keyword:'));
      const allFlags = [...new Set(list.flatMap((x) => x.meta?.flags ?? []))];
      if (list.length > 1) allFlags.push('merged_batch');
      const mergedMessageIds = list.map((x) => String(x.event?.message_id ?? x.meta?.messageId ?? '')).filter(Boolean);
      batches.push({
        event: mergedEvent,
        meta: {
          ...winner.meta,
          ...(priority ? {triggerReason: priority.meta.triggerReason, sceneTag: priority.meta.sceneTag} : {}),
          flags: allFlags,
          mergedCount: list.length,
          mergedMessageIds,
        },
      });
    }

    const waiters = slot.waiters;
    slot.waiters = [];
    const task = Promise.all(
      batches.map((b) => this.enqueue(chatId, () => this.onDeliver(b, { mergedCount: b.meta.mergedCount, queueWaitMs })))
    );
    void task.then(() => {
      for (const resolve of waiters) resolve();
    });
  }

  hasPending(chatId) {
    const slot = this.slots.get(chatId);
    return Boolean(slot && slot.items.length > 0);
  }

  hasInFlight(chatId) {
    return this.chains.has(chatId) || (this.inFlightByChat.get(chatId) ?? 0) > 0;
  }

  hasActiveWork(chatId) {
    return this.hasPending(chatId) || this.hasInFlight(chatId);
  }

  depth() {
    let queued = 0;
    for (const slot of this.slots.values()) queued += slot.items.length;
    return { activeSlots: this.slots.size, queuedItems: queued, inFlight: this.pending };
  }

  stop() {
    for (const slot of this.slots.values()) {
      if (slot.timer !== null) clearTimeout(slot.timer);
      for (const resolve of slot.waiters) resolve();
    }
    this.slots.clear();
  }
}
