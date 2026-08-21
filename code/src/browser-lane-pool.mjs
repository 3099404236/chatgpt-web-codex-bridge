function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("Browser lane request was cancelled.");
  error.name = "AbortError";
  return error;
}

function normalizedPriority(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function normalizedAffinityTtl(value, fallback = 0) {
  const number = Number(value);
  if (number === Infinity) return Infinity;
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function staleLeaseError(laneId, sessionKey, leaseEpoch) {
  const error = new Error(
    `Browser lease ${laneId}@${leaseEpoch} no longer belongs to session ${sessionKey}.`,
  );
  error.name = "StaleBrowserLeaseError";
  return error;
}

function guardedBrowser(browser, assertCurrent) {
  return new Proxy(browser, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args) => {
        assertCurrent();
        return Reflect.apply(value, receiver, args);
      };
    },
  });
}

export class BrowserLanePool {
  constructor({
    browsers,
    logger = console,
    startBeforeUse = false,
    affinityTtlMs = 0,
  } = {}) {
    if (!Array.isArray(browsers) || browsers.length === 0) {
      throw new Error("BrowserLanePool requires at least one browser lane.");
    }
    this.logger = logger;
    this.affinityTtlMs = normalizedAffinityTtl(affinityTtlMs);
    this.sequence = 0;
    this.pending = [];
    this.activeSessions = new Set();
    this.affinities = new Map();
    this.affinityTimer = null;
    this.lanes = browsers.map((browser, index) => ({
      id: `browser-${index + 1}`,
      index,
      browser,
      state: startBeforeUse ? "not_started" : "idle",
      sessionKey: null,
      ownerSessionKey: null,
      ownerLastSeenAt: null,
      ownerAffinityTtlMs: null,
      leaseEpoch: 0,
      startedJobs: 0,
      completedJobs: 0,
      failedJobs: 0,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastError: null,
    }));
  }

  run({
    sessionKey = "default",
    priority = 0,
    preferredLaneId = null,
    affinityTtlMs,
    signal,
    onLease,
  } = {}, task) {
    if (typeof task !== "function") {
      return Promise.reject(new TypeError("Browser lane work must be a function."));
    }
    if (signal?.aborted) return Promise.reject(abortError(signal));

    return new Promise((resolve, reject) => {
      const job = {
        id: ++this.sequence,
        sessionKey: String(sessionKey),
        priority: normalizedPriority(priority),
        preferredLaneId: preferredLaneId ? String(preferredLaneId) : null,
        affinityTtlMs: normalizedAffinityTtl(affinityTtlMs, this.affinityTtlMs),
        enqueuedAt: Date.now(),
        signal,
        onLease,
        task,
        resolve,
        reject,
        abortListener: null,
      };
      if (signal) {
        job.abortListener = () => {
          const index = this.pending.indexOf(job);
          if (index === -1) return;
          this.pending.splice(index, 1);
          reject(abortError(signal));
          this.#dispatch();
        };
        signal.addEventListener("abort", job.abortListener, { once: true });
      }
      this.pending.push(job);
      this.#dispatch();
    });
  }

  async start() {
    let ready = 0;
    for (const lane of this.lanes) {
      lane.state = "starting";
      try {
        if (typeof lane.browser.start === "function") await lane.browser.start();
        lane.state = "idle";
        ready += 1;
      } catch (error) {
        lane.state = "unhealthy";
        lane.lastError = error instanceof Error ? error.message : String(error);
        this.logger.error(`[bridge] ${lane.id} startup failed`, error);
      }
    }
    if (ready === 0) {
      for (const lane of this.lanes) lane.state = "idle";
      this.#dispatch();
      throw new Error("No browser lanes could be started.");
    }
    this.#dispatch();
    return { ready, total: this.lanes.length };
  }

  async close() {
    if (this.affinityTimer) clearTimeout(this.affinityTimer);
    this.affinityTimer = null;
    const error = new Error("Browser lane pool is closing.");
    for (const job of this.pending.splice(0)) {
      this.#removeAbortListener(job);
      job.reject(error);
    }
    await Promise.allSettled(this.lanes.map(async (lane) => {
      lane.state = "draining";
      if (typeof lane.browser.close === "function") await lane.browser.close();
      lane.state = "closed";
      lane.sessionKey = null;
      lane.ownerSessionKey = null;
      lane.ownerAffinityTtlMs = null;
    }));
    this.affinities.clear();
    this.activeSessions.clear();
  }

  releaseSession(sessionKey) {
    const key = String(sessionKey);
    const laneId = this.affinities.get(key);
    if (!laneId) return false;
    const lane = this.lanes.find((candidate) => candidate.id === laneId);
    if (!lane) {
      this.affinities.delete(key);
      return false;
    }
    if (lane.state === "busy" && lane.sessionKey === key) return false;
    this.affinities.delete(key);
    if (lane.ownerSessionKey === key) {
      lane.ownerSessionKey = null;
      lane.ownerLastSeenAt = null;
      lane.ownerAffinityTtlMs = null;
      lane.leaseEpoch += 1;
    }
    this.#dispatch();
    return true;
  }

  async status() {
    const lanes = await this.#laneSnapshots(false);
    const usable = lanes.filter((lane) => !["unhealthy", "closed"].includes(lane.state));
    const ready = usable.filter((lane) => ["ready", "idle", "busy", "not_started"].includes(lane.browserStatus));
    return {
      status: ready.length > 0 ? "ready" : usable.length > 0 ? "degraded" : "unavailable",
      configured: this.lanes.length,
      usable: usable.length,
      busy: this.lanes.filter((lane) => lane.state === "busy").length,
      queued: this.pending.length,
      affinityTtlMs: this.affinityTtlMs,
      lanes,
    };
  }

  async debugState() {
    const lanes = await this.#laneSnapshots(true);
    const usable = lanes.filter((lane) => !["unhealthy", "closed"].includes(lane.state));
    return {
      status: usable.length > 0 ? "ready" : "unavailable",
      configured: this.lanes.length,
      usable: usable.length,
      busy: this.lanes.filter((lane) => lane.state === "busy").length,
      queued: this.pending.length,
      affinityTtlMs: this.affinityTtlMs,
      lanes,
      activeSessions: this.activeSessions.size,
      affinities: [...this.affinities.entries()].map(([sessionKey, laneId]) => ({
        sessionKey,
        laneId,
      })),
      queue: this.pending
        .slice()
        .sort((left, right) => right.priority - left.priority || left.id - right.id)
        .map((job) => ({
          id: job.id,
          sessionKey: job.sessionKey,
          preferredLaneId: job.preferredLaneId,
          priority: job.priority,
          affinityTtlMs: job.affinityTtlMs,
          waitingMs: Date.now() - job.enqueuedAt,
        })),
    };
  }

  async #laneSnapshots(includeDebug) {
    return Promise.all(this.lanes.map(async (lane) => {
      let browserState = null;
      let browserStatus = lane.state;
      if (["busy", "starting", "not_started"].includes(lane.state)) {
        browserStatus = lane.state;
      } else if (!["unhealthy", "closed"].includes(lane.state)) {
        try {
          if (includeDebug && typeof lane.browser.debugState === "function") {
            browserState = await lane.browser.debugState();
            browserStatus = browserState?.status ?? "ready";
          } else if (typeof lane.browser.status === "function") {
            browserStatus = await lane.browser.status();
          } else {
            browserStatus = "ready";
          }
        } catch (error) {
          browserStatus = "disconnected";
          browserState = { error: error instanceof Error ? error.message : String(error) };
        }
      }
      return {
        id: lane.id,
        state: lane.state,
        browserStatus,
        sessionKey: lane.sessionKey,
        ownerSessionKey: lane.ownerSessionKey,
        ownerLastSeenAt: lane.ownerLastSeenAt
          ? new Date(lane.ownerLastSeenAt).toISOString()
          : null,
        affinityAgeMs: lane.ownerLastSeenAt ? Date.now() - lane.ownerLastSeenAt : null,
        ownerAffinityTtlMs: lane.ownerAffinityTtlMs,
        affinityExpiresAt:
          lane.ownerLastSeenAt && Number.isFinite(lane.ownerAffinityTtlMs)
            ? new Date(lane.ownerLastSeenAt + lane.ownerAffinityTtlMs).toISOString()
            : null,
        leaseEpoch: lane.leaseEpoch,
        startedJobs: lane.startedJobs,
        completedJobs: lane.completedJobs,
        failedJobs: lane.failedJobs,
        lastStartedAt: lane.lastStartedAt,
        lastFinishedAt: lane.lastFinishedAt,
        lastError: lane.lastError,
        browser: browserState,
      };
    }));
  }

  #affinityLane(sessionKey) {
    const laneId = this.affinities.get(sessionKey);
    if (!laneId) return null;
    const lane = this.lanes.find((candidate) => candidate.id === laneId);
    if (!lane || lane.ownerSessionKey !== sessionKey) {
      this.affinities.delete(sessionKey);
      return null;
    }
    return lane;
  }

  #hasPendingSession(sessionKey) {
    return this.pending.some((job) => job.sessionKey === sessionKey);
  }

  #isReclaimable(lane, now = Date.now()) {
    if (lane.state !== "idle" || !lane.ownerSessionKey) return false;
    if (this.activeSessions.has(lane.ownerSessionKey)) return false;
    if (this.#hasPendingSession(lane.ownerSessionKey)) return false;
    const ttl = normalizedAffinityTtl(lane.ownerAffinityTtlMs, this.affinityTtlMs);
    if (ttl === Infinity) return false;
    return now - Number(lane.ownerLastSeenAt ?? 0) >= ttl;
  }

  #candidateLaneForJob(job) {
    const affinityLane = this.#affinityLane(job.sessionKey);
    if (affinityLane) return affinityLane.state === "idle" ? affinityLane : null;

    if (job.preferredLaneId) {
      const preferred = this.lanes.find((lane) => lane.id === job.preferredLaneId);
      if (
        preferred?.state === "idle" &&
        (!preferred.ownerSessionKey ||
          preferred.ownerSessionKey === job.sessionKey ||
          this.#isReclaimable(preferred))
      ) {
        return preferred;
      }
    }

    const unowned = this.lanes.find(
      (lane) => lane.state === "idle" && !lane.ownerSessionKey,
    );
    if (unowned) return unowned;

    return this.lanes
      .filter((lane) => this.#isReclaimable(lane))
      .sort((left, right) =>
        Number(left.ownerLastSeenAt ?? 0) - Number(right.ownerLastSeenAt ?? 0)
      )[0] ?? null;
  }

  #nextDispatchable() {
    const candidates = this.pending
      .map((job, index) => ({ job, index }))
      .filter(({ job }) => !this.activeSessions.has(job.sessionKey))
      .sort((left, right) =>
        right.job.priority - left.job.priority || left.job.id - right.job.id
      );
    for (const candidate of candidates) {
      const lane = this.#candidateLaneForJob(candidate.job);
      if (lane) return { ...candidate, lane };
    }
    return null;
  }

  #dispatch() {
    if (this.affinityTimer) clearTimeout(this.affinityTimer);
    this.affinityTimer = null;
    while (true) {
      const next = this.#nextDispatchable();
      if (!next) break;
      const [job] = this.pending.splice(next.index, 1);
      this.#removeAbortListener(job);
      if (job.signal?.aborted) {
        job.reject(abortError(job.signal));
        continue;
      }
      this.#startJob(next.lane, job);
    }
    this.#scheduleAffinityExpiryWakeup();
  }

  #scheduleAffinityExpiryWakeup() {
    if (this.pending.length === 0 || this.lanes.length === 0) return;
    const now = Date.now();
    const expirations = this.lanes
      .filter(
        (lane) =>
          lane.state === "idle" &&
          lane.ownerSessionKey &&
          !this.activeSessions.has(lane.ownerSessionKey) &&
          !this.#hasPendingSession(lane.ownerSessionKey) &&
          Number.isFinite(normalizedAffinityTtl(lane.ownerAffinityTtlMs, this.affinityTtlMs)),
      )
      .map(
        (lane) =>
          Number(lane.ownerLastSeenAt ?? now) +
          normalizedAffinityTtl(lane.ownerAffinityTtlMs, this.affinityTtlMs),
      );
    if (expirations.length === 0) return;
    const waitMs = Math.max(1, Math.min(...expirations) - now);
    this.affinityTimer = setTimeout(() => {
      this.affinityTimer = null;
      this.#dispatch();
    }, Math.min(waitMs, 2_147_483_647));
  }

  #claimLane(lane, sessionKey, affinityTtlMs) {
    if (lane.ownerSessionKey && lane.ownerSessionKey !== sessionKey) {
      if (this.affinities.get(lane.ownerSessionKey) === lane.id) {
        this.affinities.delete(lane.ownerSessionKey);
      }
    }
    lane.ownerSessionKey = sessionKey;
    lane.ownerLastSeenAt = Date.now();
    lane.ownerAffinityTtlMs = affinityTtlMs;
    this.affinities.set(sessionKey, lane.id);
  }

  #startJob(lane, job) {
    this.#claimLane(lane, job.sessionKey, job.affinityTtlMs);
    lane.state = "busy";
    lane.sessionKey = job.sessionKey;
    lane.leaseEpoch += 1;
    lane.startedJobs += 1;
    lane.lastStartedAt = new Date().toISOString();
    lane.lastError = null;
    this.activeSessions.add(job.sessionKey);
    const leaseEpoch = lane.leaseEpoch;
    let settled = false;
    const assertCurrent = () => {
      if (
        lane.state !== "busy" ||
        lane.sessionKey !== job.sessionKey ||
        lane.ownerSessionKey !== job.sessionKey ||
        lane.leaseEpoch !== leaseEpoch
      ) {
        throw staleLeaseError(lane.id, job.sessionKey, leaseEpoch);
      }
    };
    const lease = {
      laneId: lane.id,
      laneIndex: lane.index,
      leaseEpoch,
      queueWaitMs: Date.now() - job.enqueuedAt,
      assertCurrent,
    };
    try {
      job.onLease?.(lease);
    } catch {}

    const finish = () => {
      if (settled) return false;
      settled = true;
      this.#removeAbortListener(job);
    lane.state = "idle";
    lane.sessionKey = null;
    lane.ownerLastSeenAt = Date.now();
    lane.lastFinishedAt = new Date().toISOString();
    this.activeSessions.delete(job.sessionKey);
    if (job.affinityTtlMs === 0 && !this.#hasPendingSession(job.sessionKey)) {
      this.affinities.delete(job.sessionKey);
      lane.ownerSessionKey = null;
      lane.ownerLastSeenAt = null;
      lane.ownerAffinityTtlMs = null;
      lane.leaseEpoch += 1;
    }
    this.#dispatch();
      return true;
    };

    if (job.signal) {
      job.abortListener = () => {
        const error = abortError(job.signal);
        Promise.resolve()
          .then(() => lane.browser?.close?.())
          .catch(() => {})
          .finally(() => {
            if (!finish()) return;
            lane.failedJobs += 1;
            lane.lastError = error instanceof Error ? error.message : String(error);
            job.reject(error);
          });
      };
      job.signal.addEventListener("abort", job.abortListener, { once: true });
    }

    Promise.resolve()
      .then(() => job.task(guardedBrowser(lane.browser, assertCurrent), lease))
      .then((value) => {
        if (!finish()) return;
        lane.completedJobs += 1;
        job.resolve(value);
      }, (error) => {
        if (!finish()) return;
        lane.failedJobs += 1;
        lane.lastError = error instanceof Error ? error.message : String(error);
        job.reject(error);
      });
  }

  #removeAbortListener(job) {
    if (job.signal && job.abortListener) {
      job.signal.removeEventListener("abort", job.abortListener);
    }
  }
}
