"use strict";
// Things all bots share: the "which world is each player in" tracker and the
// target-claims table (so two bots never TPA the same player at once).

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

function createWorldTracker(config, addLog) {
  const cfg = config.worldTracker || {};
  const enabled = cfg.enabled !== false;
  const cacheMs = Number(cfg.cacheMs || 20000);
  const timeoutMs = Number(cfg.timeoutMs || 4000);
  const failBackoffMs = Number(cfg.failBackoffMs || 60000);
  const command = cfg.command || "/playerworlds";
  const prefix = cfg.responsePrefix || "BWORLDS|";
  const members = new Set();
  let cache = { at: 0, map: new Map() };
  let inflight = null;
  let failedAt = 0;
  let lastWarn = 0;
  let rr = 0;

  return {
    enabled,
    register(inst) { members.add(inst); },
    invalidate() { cache.at = 0; failedAt = 0; },
    // Synchronous: last known world of a player (null if unknown / too old).
    cachedWorld(name, maxAgeMs) {
      if (!name || Date.now() - cache.at > Number(maxAgeMs || cacheMs * 3)) return null;
      return cache.map.get(String(name).toLowerCase()) || null;
    },
    // Async: fresh-enough map of name(lowercase) -> world, or null when unavailable.
    async refresh(force) {
      if (!enabled) return null;
      const now = Date.now();
      if (!force && now - cache.at < cacheMs && cache.map.size) return cache.map;
      if (inflight) return inflight;
      if (!force && now - failedAt < failBackoffMs) return null;
      const online = [...members].filter((m) => m.isOnline());
      if (!online.length) return null;
      const inst = online[rr++ % online.length];
      inflight = inst.queryWorlds(command, prefix, timeoutMs)
        .then((map) => {
          if (map && map.size) { cache = { at: Date.now(), map }; failedAt = 0; return map; }
          failedAt = Date.now();
          if (Date.now() - lastWarn > 120000) {
            lastWarn = Date.now();
            addLog(`[World] No reply to ${command}. Install world-tracker.sk on the server (see README) or set worldTracker.enabled=false.`);
          }
          return null;
        })
        .catch(() => { failedAt = Date.now(); return null; })
        .finally(() => { inflight = null; });
      return inflight;
    },
  };
}

function createClaims() {
  const table = new Map(); // playerLower -> { by, until }
  const clean = () => { const n = Date.now(); for (const [k, v] of table) if (v.until <= n) table.delete(k); };
  return {
    heldByOther(player, by) {
      clean();
      const c = table.get(String(player).toLowerCase());
      return !!c && c.by !== by;
    },
    claim(player, by, ms) {
      clean();
      const k = String(player).toLowerCase();
      const c = table.get(k);
      if (c && c.by !== by) return false;
      table.set(k, { by, until: Date.now() + Number(ms || 45000) });
      return true;
    },
    release(by) { for (const [k, v] of table) if (v.by === by) table.delete(k); },
  };
}

module.exports = { createWorldTracker, createClaims, norm };
