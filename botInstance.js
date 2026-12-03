"use strict";
// One independent bot (own connection, state, PvP loop, reconnect logic).
// index.js creates several of these in a single process.

const mineflayer = require("mineflayer");
const { Movements, pathfinder, goals } = require("mineflayer-pathfinder");
const { GoalBlock } = goals;
const pvpPlugin = require("mineflayer-pvp").plugin;
const config = require("./settings.json");
const { norm } = require("./shared");

function createInstance(username, helpers) {
  const log = (m, ...rest) => helpers.addLog(`[${username}] ${m}`);
  const sendDiscordWebhook = helpers.sendDiscordWebhook || (() => {});
  const tracker = helpers.worlds || { enabled: false, refresh: async () => null, invalidate() {}, cachedWorld: () => null };
  const claims = helpers.claims || { heldByOther: () => false, claim: () => true, release() {} };
  const worldIn = (w, list) => !!w && (list || []).some((x) => norm(x) === norm(w));
  const arena = { pending: false, active: false, opponent: null, since: 0, from: null };
  const teamLower = new Set([
    ...(((config.playerPvp || {}).botTeam) || []),
    ...((config.bots || []).map((b) => (typeof b === "string" ? b : b.username))),
  ].filter(Boolean).map((x) => String(x).toLowerCase()));

  let bot = null;
  let running = false;
  let activeIntervals = [];
  let tpaGen = 0;
  let reconnectTimeoutId = null;
  let connectionTimeoutId = null;
  let isReconnecting = false;
  const botState = {
    connected: false,
    lastActivity: Date.now(),
    reconnectAttempts: 0,
    startTime: Date.now(),
    errors: [],
    wasThrottled: false,
  };

  function clearBotTimeouts() {
    if (reconnectTimeoutId) { clearTimeout(reconnectTimeoutId); reconnectTimeoutId = null; }
    if (connectionTimeoutId) { clearTimeout(connectionTimeoutId); connectionTimeoutId = null; }
  }
  function clearAllIntervals() {
    activeIntervals.forEach((id) => clearInterval(id));
    activeIntervals = [];
    if (tpaCycle) { clearInterval(tpaCycle); tpaCycle = null; }
    tpaGen++;
    claims.release(username);
    resetArena();
  }
  function addInterval(callback, delay) {
    const id = setInterval(callback, delay);
    activeIntervals.push(id);
    return id;
  }

  function getReconnectDelay() {
    if (botState.wasThrottled) {
      botState.wasThrottled = false;
      const throttleDelay = 60000 + Math.floor(Math.random() * 60000);
      log(
        `[Bot] Throttle detected - using extended delay: ${throttleDelay / 1000}s`,
      );
      return throttleDelay;
    }

    // FIX: read auto-reconnect-delay from settings as base delay
    const baseDelay = config.utils["auto-reconnect-delay"] || 3000;
    const maxDelay = config.utils["max-reconnect-delay"] || 30000;
    const delay = Math.min(
      baseDelay * Math.pow(2, botState.reconnectAttempts),
      maxDelay,
    );
    const jitter = Math.floor(Math.random() * 2000);
    return delay + jitter;
  }



  // ============================================================
  // AUTH + RANDOM PLAYER TPA/PVP
  // ============================================================
  let authState = { registered: false, loggedIn: false, registerSent: false, loginSent: false };
  let afterAuthCommandsStarted = false;
  let tpaTimer = null;
  let tpaRetryTimer = null;
  let tpaTarget = null;
  let tpaAccepted = false;
  let tpaCycle = null;
  let startupNotified = false;
  let startupRetryTimer = null;

  function notifyStartupReady() {
    if (startupNotified) return;
    startupNotified = true;
    if (startupRetryTimer) { clearTimeout(startupRetryTimer); startupRetryTimer = null; }
    log("[Startup] Initial setup complete; next bot may join.");
    try {
      if (typeof helpers.onStartupReady === "function") helpers.onStartupReady(username);
    } catch (e) { log("[Startup] Queue callback failed: " + e.message); }
  }


  function renderAuthCommand(template, password, confirmPassword) {
    return String(template || "").replace(/\{password\}/g, password)
      .replace(/\{registerPassword\}/g, password)
      .replace(/\{loginPassword\}/g, password)
      .replace(/\{confirmPassword\}/g, confirmPassword);
  }

  function runAfterAuthCommands(bot) {
    if (afterAuthCommandsStarted || !bot || !bot.chat) return;
    afterAuthCommandsStarted = true;
    log("[Cycle] Starting spawn → kit → equip → RTP sequence after auth.");
    runSpawnCycle(bot, "auth").catch(e => log("[Cycle] Initial sequence error: " + e.message));
  }

  function attachAutoAuth(bot) {
    const auth = config.utils && config.utils["auto-auth"];
    if (!auth || auth.enabled === false) return;
    const registerPass = String(auth.registerPassword || auth.password || "");
    const loginPass = String(auth.loginPassword || auth.password || "");
    const sendRegister = () => {
      if (authState.registerSent || !registerPass || !bot || !bot.chat) return;
      authState.registerSent = true;
      const command = renderAuthCommand(auth.registerCommand || "/register {password} {password}", registerPass, registerPass);
      setTimeout(() => { try { bot.chat(command); log("[Auth] Register command sent."); } catch (e) { log("[Auth] Register failed: "+e.message); } }, auth.commandDelayMs || 1200);
    };
    const sendLogin = () => {
      if (authState.loginSent || !loginPass || !bot || !bot.chat) return;
      authState.loginSent = true;
      const command = renderAuthCommand(auth.loginCommand || "/login {password}", loginPass, loginPass);
      setTimeout(() => { try { bot.chat(command); log("[Auth] Login command sent."); } catch (e) { log("[Auth] Login failed: "+e.message); } }, auth.commandDelayMs || 1200);
    };
    const handle = (raw) => {
      const text = String(raw || "").replace(/§[0-9a-fk-or]/gi, "").toLowerCase();
      if (/already registered|already exists|already have an account|already registered/i.test(text)) {
        authState.registered = true; sendLogin(); return;
      }
      if (/\/register|register.*password|please register|registration|create.*password|register.*account/i.test(text)) {
        sendRegister(); return;
      }
      if (/\/login|please login|log in|not logged in|authenticate|enter.*password/i.test(text)) {
        sendLogin(); return;
      }
      if (/successfully registered|registration successful|registered successfully/i.test(text)) {
        authState.registered = true; sendLogin();
      }
      if (/successfully logged|logged in|login successful|you are now authenticated|you have successfully logged|authentication successful/i.test(text)) {
        authState.loggedIn = true;
        log("[Auth] Login confirmed.");
        runAfterAuthCommands(bot);
      }
    };
    bot.on("messagestr", handle);
    bot.on("message", (jsonMsg) => { try { handle(jsonMsg.toString()); } catch (_) {} });
    // Some auth plugins do not send a readable prompt; only send configured fallback after delay.
    setTimeout(() => { if (!authState.registerSent && !authState.loginSent) sendRegister(); }, auth.registerFallbackMs || 7000);
    setTimeout(() => { if (!authState.loggedIn && !authState.loginSent) sendLogin(); }, auth.loginFallbackMs || 12000);
  }

  async function equipBestSword(bot) {
    if (!bot || !bot.inventory || bot.__scarletEquippingSword) return;
    const swords = bot.inventory.items().filter(i => /(?:netherite|diamond|iron|stone|golden|wooden)_sword/.test(i.name));
    const rank = { netherite_sword: 6, diamond_sword: 5, iron_sword: 4, stone_sword: 3, golden_sword: 2, wooden_sword: 1 };
    swords.sort((a,b) => (rank[b.name] || 0) - (rank[a.name] || 0));
    const sword = swords[0];
    if (!sword) return;
    if (bot.heldItem && bot.heldItem.type === sword.type) return;
    bot.__scarletEquippingSword = true;
    try { await bot.equip(sword, "hand"); }
    catch (e) { log("[Weapon] Sword equip failed: " + e.message); }
    finally { bot.__scarletEquippingSword = false; }
  }


  const cycleWait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  async function equipAvailableArmor(bot) {
    const slots = ["head", "torso", "legs", "feet"];
    const suffixes = ["helmet", "chestplate", "leggings", "boots"];
    for (let i = 0; i < slots.length; i++) {
      const item = bot.inventory.items().find(it => it.name.toLowerCase().endsWith(suffixes[i]));
      if (item) { try { await bot.equip(item, slots[i]); } catch (e) { log("[Cycle] Armor equip failed: " + e.message); } }
    }
  }

  // ---- Bot team protection: the 10 team bots never target each other ----
  function buildFriendlySet(bot, cfg) {
    cfg = cfg || {};
    const names = [bot.username, ...(cfg.excludePlayers || [])];
    if (cfg.teamProtection !== false) names.push(...(cfg.botTeam || []));
    if (cfg.teamProtection !== false) names.push(...(config.bots || []).map(b => (typeof b === "string" ? b : b.username)));
    return new Set(names.filter(Boolean).map(x => String(x).toLowerCase()));
  }

  // ---- Kit economy guard: /sm27 only when armor is missing or the bot is empty ----
  function armorSlotsFilled(bot) {
    return [5, 6, 7, 8].every(i => bot.inventory && bot.inventory.slots[i]);
  }
  function inventoryIsEmpty(bot) {
    return !bot.inventory || bot.inventory.items().length === 0;
  }
  async function kitNeeded(bot) {
    // If a full armor set is sitting in the inventory, wear it first - no kit needed.
    await equipAvailableArmor(bot);
    const filled = armorSlotsFilled(bot);
    const empty = inventoryIsEmpty(bot) && ![5, 6, 7, 8].some(i => bot.inventory.slots[i]);
    return { needed: !filled || empty, filled, empty };
  }

  function startTpaCycle(bot) {
    if (tpaCycle) clearInterval(tpaCycle);
    const cfg = config.playerPvp || {};
    const excluded = buildFriendlySet(bot, cfg);
    const tpaWorlds = cfg.tpaWorlds || ["world"];
    const dedupe = cfg.avoidDuplicateTargets !== false;
    const onUnavailable = String((config.worldTracker || {}).onUnavailable || "skip").toLowerCase();
    let sending = false;
    let lastNote = 0;
    const note = (m) => { if (Date.now() - lastNote > 60000) { lastNote = Date.now(); log(m); } };
    const blocked = () => !botState.connected || !bot.entity || !bot.__scarletPvpReady ||
      bot.__scarletPvpActive || arena.pending || arena.active;
    const send = async () => {
      if (!bot || blocked() || sending) return;
      sending = true;
      try {
        // Whole online list: after /rtp the bot is far away, others are not loaded entities.
        const eligible = Object.values(bot.players || {})
          .filter(p => p && p.username && !excluded.has(p.username.toLowerCase()))
          .map(p => p.username);
        if (!eligible.length) return;
        let pool = eligible;
        if (tracker.enabled) {
          const map = await tracker.refresh();
          if (blocked()) return; // state changed while waiting for the world list
          if (!map) {
            if (onUnavailable !== "send") { note("[TPA] World info unavailable - not sending requests (worldTracker.onUnavailable = skip)."); return; }
          } else {
            const mine = map.get(bot.username.toLowerCase());
            if (mine && !worldIn(mine, tpaWorlds)) { note(`[TPA] I am in world "${mine}" - waiting until I am in the main world.`); return; }
            // Only players who are inside the main world - never lobby / spawn / arena.
            pool = eligible.filter(n => worldIn(map.get(n.toLowerCase()), tpaWorlds));
          }
        }
        // One bot per player: a second request would overwrite the first one.
        if (dedupe) pool = pool.filter(n => !claims.heldByOther(n, username));
        if (!pool.length) { note("[TPA] No free player in the main world right now."); return; }
        const target = pool[Math.floor(Math.random() * pool.length)];
        claims.release(username);
        claims.claim(target, username, Number(cfg.tpaAcceptWindowMs || 45000));
        const command = String(cfg.tpaCommand || "/tpa {player}").replace(/\{player\}/g, target);
        bot.__scarletTpa = { target, sentAt: Date.now(), from: bot.entity.position.clone() };
        bot.chat(command);
        log(`[TPA] Sent request to ${target}.`);
      } catch (e) { log("[TPA] Request failed: " + e.message); }
      finally { sending = false; }
    };
    bot.__scarletTpaNow = () => { send().catch(() => {}); };
    bot.__scarletTpaNow();
    // New request every 30-40 s (random) for as long as a player stays in the main world.
    const gen = ++tpaGen;
    const minMs = Number(cfg.tpaMinMs || 30000);
    const maxMs = Math.max(minMs, Number(cfg.tpaMaxMs || 40000));
    const loop = () => {
      if (gen !== tpaGen) return;
      tpaCycle = setTimeout(() => {
        if (gen !== tpaGen) return;
        send().catch(() => {}).then(loop);
      }, minMs + Math.random() * (maxMs - minMs));
    };
    loop();
  }

  async function runSpawnCycle(bot, reason = "spawn") {
    if (!bot || !botState.connected || bot.__scarletCycleRunning) return;
    if (arena.pending || arena.active) { log("[Cycle] Arena mode - skipping normal setup."); return; }
    bot.__scarletCycleRunning = true;
    bot.__scarletPvpReady = false;
    bot.__scarletTpa = null;
    const epoch = bot.__scarletEpoch || 0;
    let cycleComplete = false;
    if (bot.pvp) { try { bot.pvp.stop(); } catch (_) {} }
    try {
      const cfg = config.utils || {};
      const send = async (cmd, wait = 3000) => {
        if (!cmd || !String(cmd).trim()) return;
        if (!botState.connected || !bot.chat) throw new Error("bot is not connected");
        if ((bot.__scarletEpoch || 0) !== epoch) throw new Error("bot died during cycle - restarting");
        bot.chat(String(cmd).trim());
        log(`[Cycle] Sent ${String(cmd).trim()}`);
        await cycleWait(Math.max(0, Number(wait) || 0));
      };

      // Strict order: spawn -> armor kit -> optional news -> RTP -> optional post-RTP command.
      await send(cfg.spawnCommand || "/spawn", cfg.spawnWaitMs ?? 4500);
      tracker.invalidate();

      if (cfg.requestKit !== false) {
        await send(cfg.kitCommand || "/sm27", cfg.kitWaitMs ?? 6000);
      }
      await equipAvailableArmor(bot);

      if (cfg.newsCommand) {
        await send(cfg.newsCommand, cfg.newsWaitMs ?? 2500);
      }

      await send(cfg.rtpCommand || "/rtp", cfg.rtpWaitMs ?? 9000);

      if (cfg.afterRtpCommand) {
        await send(cfg.afterRtpCommand, cfg.afterRtpWaitMs ?? 2500);
      }

      await equipAvailableArmor(bot);
      await equipBestSword(bot);
      await ensureOffhandTotem(bot);
      bot.__scarletPvpReady = true;
      tracker.invalidate();
      log(`[Cycle] ${reason} setup complete; starting player TPA/PvP request cycle.`);
      startTpaCycle(bot);
      cycleComplete = true;
    } catch (e) {
      log("[Cycle] Sequence failed: " + e.message);
      // Keep the global join queue blocked until this bot finishes its initial setup.
      if (!startupNotified && botState.connected && running && !startupRetryTimer) {
        startupRetryTimer = setTimeout(() => {
          startupRetryTimer = null;
          if (botState.connected && !startupNotified) runSpawnCycle(bot, "startup-retry").catch(() => {});
        }, Number((config.utils || {}).startupRetryMs || 8000));
      }
    } finally {
      bot.__scarletCycleRunning = false;
      if (cycleComplete && !startupNotified) notifyStartupReady();
    }
  }

  async function ensureOffhandTotem(bot) {
    try {
      if (!bot || !bot.inventory) return;
      const off = bot.inventory.slots[45];
      if (off && off.name === "totem_of_undying") return;
      const totem = bot.inventory.items().find(i => i.name === "totem_of_undying");
      if (totem) { await bot.equip(totem, "off-hand"); return; }
      if (!off) {
        const shield = bot.inventory.items().find(i => i.name === "shield");
        if (shield) await bot.equip(shield, "off-hand");
      }
    } catch (e) { log("[Offhand] Equip failed: " + e.message); }
  }

  // ---- Resupply: when the bot runs low during PvP it asks the supply script ----
  function resupplyModule(bot) {
    const cfg = (config.playerPvp && config.playerPvp.resupply) || {};
    if (cfg.enabled === false) return;
    const command = cfg.command || "/sm27supply";
    const items = cfg.items || [];
    const armorIds = cfg.armor || ["netherite_helmet", "netherite_chestplate", "netherite_leggings", "netherite_boots"];
    const lastReq = {};
    let lastAny = 0;
    const count = (id) => (bot.inventory ? bot.inventory.slots.filter(Boolean).filter(i => i.name === id).reduce((s, i) => s + i.count, 0) : 0);
    const request = (id, amount) => {
      const now = Date.now();
      if (now - lastAny < Number(cfg.globalGapMs || 3500)) return false;
      if (now - (lastReq[id] || 0) < Number(cfg.itemGapMs || 15000)) return false;
      lastAny = now; lastReq[id] = now;
      try { bot.chat(`${command} ${id} ${amount}`); log(`[Resupply] Asked supply for ${amount}x ${id}.`); }
      catch (e) { log("[Resupply] Request failed: " + e.message); }
      return true;
    };
    addInterval(() => {
      if (!bot || !botState.connected || !bot.entity || !bot.inventory) return;
      if (!bot.__scarletPvpReady || bot.__scarletCycleRunning || bot.health <= 0) return;
      ensureOffhandTotem(bot).catch(() => {});
      if (arenaBlocksKit()) return; // never call /sm27supply inside the arena
      // Missing armor pieces (broken mid-fight) - ask for the single piece.
      const slotIdx = [5, 6, 7, 8];
      for (let i = 0; i < 4; i++) {
        if (!bot.inventory.slots[slotIdx[i]] && count(armorIds[i]) === 0) {
          if (request(armorIds[i], 1)) return;
        } else if (!bot.inventory.slots[slotIdx[i]] && count(armorIds[i]) > 0) {
          equipAvailableArmor(bot).catch(() => {});
        }
      }
      for (const it of items) {
        const have = count(it.id);
        if (have < Number(it.min || 1)) {
          if (request(it.id, Math.max(1, Number(it.target || it.min || 1) - have))) return;
        }
      }
    }, Number(cfg.checkIntervalMs || 3000));
  }

  function playerPvpModule(bot) {
    const pvpCfg = config.playerPvp || {};
    if (pvpCfg.enabled === false) return;
    const excluded = buildFriendlySet(bot, pvpCfg);
    const targetMode = String(pvpCfg.targetMode || "retaliate_on_hit").toLowerCase();
    const detectionRange = Number(pvpCfg.detectionRange || 24);
    const stopRange = Number(pvpCfg.stopRange || 40);
    const reachCfg = Number(pvpCfg.attackRange || 3.3);
    const comboCfg = pvpCfg.combo || {};
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const findItem = (names) => bot.inventory && bot.inventory.items().find(i => names.includes(i.name));
    const SPEARS = ["netherite_spear", "diamond_spear", "iron_spear", "golden_spear", "copper_spear", "stone_spear", "wooden_spear"];

    // Movement profile used only while chasing a player.
    const fightMove = new Movements(bot, require("minecraft-data")(bot.version));
    fightMove.canDig = false;
    fightMove.allowFreeMotion = false;
    fightMove.allowSprinting = true;
    fightMove.allowParkour = true;
    fightMove.canOpenDoors = true;
    fightMove.maxDropDown = 6;
    fightMove.liquidCost = 20;

    let currentTarget = null;
    let lastRetaliation = 0;
    let acceptedAt = 0;
    let missingSince = 0;
    let comboBusy = false;
    let mode = "far";            // "far" = pathfinder chase, "close" = direct melee movement
    let goalForId = null;
    let lastHitAt = 0;
    let lastWindAt = 0;
    let lastEatAt = 0;
    let lastPearlAt = 0;
    let lastSwordAt = 0;
    let spearUntil = 0;
    let strafeDir = 1;
    let strafeUntil = 0;
    let manualUntil = 0;
    let manualStrafe = 0;
    let digUntil = 0;
    let stuckCount = 0;
    let lastPos = null;
    let lastPosAt = 0;
    let tickN = 0;
    // Mace smash state
    let smashUntil = 0;
    let smashStart = 0;
    let smashAirborne = false;
    let smashChain = 0;
    let lastMaceHitAt = 0;
    bot.__scarletPvpActive = false;

    const swingCooldown = (name) => {
      if (/mace$/.test(name)) return 1700;
      if (/_axe$/.test(name)) return 1050;
      if (/spear$/.test(name)) return 900;
      return 640;
    };
    const targetEntity = () => {
      const p = currentTarget && bot.players && bot.players[currentTarget];
      const e = p && p.entity;
      return e && e.position && e.isValid !== false ? e : null;
    };
    const clearControls = () => {
      for (const c of ["forward", "back", "left", "right", "sprint", "jump", "sneak"]) {
        try { bot.setControlState(c, false); } catch (_) {}
      }
    };
    const aimAt = (pos) => {
      try { const p = bot.lookAt(pos, true); if (p && p.catch) p.catch(() => {}); } catch (_) {}
    };

    const endFight = (why) => {
      if (!currentTarget) return;
      log(`[PlayerPvP] Fight with ${currentTarget} ended (${why}).`);
      currentTarget = null;
      bot.__scarletPvpActive = false;
      goalForId = null; stuckCount = 0; smashUntil = 0; manualUntil = 0; digUntil = 0; mode = "far";
      fightMove.canDig = false;
      try { bot.pathfinder.setGoal(null); } catch (_) {}
      clearControls();
      claims.release(username);
      try { if (arena.active && bot.__scarletArenaFightEnded) bot.__scarletArenaFightEnded(why); } catch (_) {}
      // Look for the next opponent shortly after a fight ends.
      setTimeout(() => {
        try { if (!bot.__scarletPvpActive && bot.__scarletTpaNow) bot.__scarletTpaNow(); } catch (_) {}
      }, 2500);
    };
    const startFight = (name, why) => {
      const nk = String(name || "").toLowerCase();
      // The arena challenger may be on the exclude list (e.g. the owner) - but never a team bot.
      const arenaOpponent = arena.active && arena.opponent && !teamLower.has(nk) && nk === String(arena.opponent).toLowerCase();
      if (!name || (excluded.has(nk) && !arenaOpponent)) return false;
      if (currentTarget === name) return true;
      try { if (bot.pvp) bot.pvp.stop(); } catch (_) {}
      currentTarget = name;
      claims.claim(name, username, 300000);
      bot.__scarletPvpActive = true;
      goalForId = null; stuckCount = 0; lastPos = null; missingSince = 0; mode = "far"; smashUntil = 0; manualUntil = 0;
      try { bot.setControlState("sneak", false); } catch (_) {}
      equipBestSword(bot).catch(() => {});
      log(`[PlayerPvP] Fight started with ${name} (${why}).`);
      return true;
    };

    bot.__scarletEndFight = endFight;
    bot.__scarletArenaFight = (name) => { acceptedAt = Date.now(); return startFight(name, "arena"); };

    // ---- item helpers ----
    const throwItem = async (item, aimPos, holdMs) => {
      if (!item || comboBusy || !bot.entity) return false;
      comboBusy = true;
      try {
        await bot.equip(item, "hand");
        if (aimPos) await bot.lookAt(aimPos, true);
        bot.activateItem();
        await sleep(holdMs || 140);
        try { bot.deactivateItem(); } catch (_) {}
        return true;
      } catch (e) {
        log("[Combo] Item use failed: " + e.message);
        return false;
      } finally { comboBusy = false; }
    };

    // Heal: eat a golden apple (enchanted one when critical) in the middle of the fight.
    const eatItem = async (item) => {
      if (!item || comboBusy || !bot.entity) return;
      comboBusy = true;
      try {
        await bot.equip(item, "hand");
        try { await Promise.race([bot.consume(), sleep(2400)]); }
        catch (_) { bot.activateItem(); await sleep(1700); try { bot.deactivateItem(); } catch (__) {} }
        log(`[Heal] Ate ${item.name} (HP ${Math.round(bot.health)}).`);
      } catch (e) {
        log("[Heal] Eat failed: " + e.message);
      } finally { comboBusy = false; lastSwordAt = 0; }
    };

    // Wind-charge launch + mace smash: jump, blast the ground under the bot,
    // switch to the mace and hit the target while falling (Wind Burst re-launches for a chain).
    const startSmash = async (mace) => {
      const wind = findItem(["wind_charge"]);
      if (!wind || !mace || comboBusy || !bot.entity) return;
      comboBusy = true;
      lastWindAt = Date.now();
      try {
        await bot.equip(wind, "hand");
        bot.setControlState("jump", true);
        await sleep(110);
        await bot.lookAt(bot.entity.position.offset(0, -1.6, 0), true);
        bot.activateItem();
        await sleep(110);
        try { bot.deactivateItem(); } catch (_) {}
        bot.setControlState("jump", false);
        await bot.equip(mace, "hand");
        smashStart = Date.now();
        smashUntil = smashStart + 3200;
        smashAirborne = false;
        smashChain = 0;
      } catch (e) {
        log("[Combo] Smash setup failed: " + e.message);
      } finally { comboBusy = false; }
    };

    // ---- target acquisition ----
    // after_tpa_accept: the server teleports the bot shortly after the /tpa request
    // was sent -> the requested player becomes the target.
    bot.on("forcedMove", () => {
      if (targetMode !== "after_tpa_accept") return;
      const t = bot.__scarletTpa;
      if (!t || !bot.entity || !bot.__scarletPvpReady) return;
      if (Date.now() - t.sentAt > Number(pvpCfg.tpaAcceptWindowMs || 45000)) { bot.__scarletTpa = null; return; }
      if (bot.entity.position.distanceTo(t.from) < 8) return;
      bot.__scarletTpa = null;
      acceptedAt = Date.now();
      startFight(t.target, "tpa accepted");
    });

    // attack_on_sight: engage the closest eligible player in range.
    addInterval(() => {
      if (targetMode !== "attack_on_sight" || currentTarget) return;
      if (!botState.connected || !bot.entity || !bot.__scarletPvpReady) return;
      const candidate = Object.values(bot.players || {})
        .filter(p => p && p.username && p.entity && p.entity.position && !excluded.has(p.username.toLowerCase()))
        .map(p => ({ username: p.username, distance: bot.entity.position.distanceTo(p.entity.position) }))
        .filter(p => p.distance <= detectionRange)
        .sort((a, b) => a.distance - b.distance)[0];
      if (candidate) startFight(candidate.username, "seen nearby");
    }, 400);

    // Every mode: hit back at whoever damages the bot.
    bot.on("entityHurt", (hurtEntity) => {
      if (!botState.connected || !bot.entity || hurtEntity !== bot.entity || !bot.__scarletPvpReady) return;
      const now = Date.now();
      if (now - lastRetaliation < 1200 || currentTarget) return;
      const attacker = Object.values(bot.players || {})
        .filter(p => p && p.username && p.entity && p.entity.position && !excluded.has(p.username.toLowerCase()))
        .map(p => ({ username: p.username, distance: bot.entity.position.distanceTo(p.entity.position) }))
        .filter(p => p.distance <= Number(pvpCfg.retaliateRange || 8))
        .sort((a, b) => a.distance - b.distance)[0];
      if (!attacker) return;
      lastRetaliation = now;
      startFight(attacker.username, "retaliation");
    });

    bot.on("death", () => { endFight("bot died"); });
    bot.on("entityDead", (e) => {
      if (e && e.type === "player" && e.username === currentTarget) setTimeout(() => endFight("target died"), 800);
    });

    // ---- main fight loop (every physics tick) ----
    bot.on("physicsTick", () => {
      if (!currentTarget || !botState.connected || !bot.entity || !bot.__scarletPvpReady) return;
      const now = Date.now();
      const ent = targetEntity();
      if (!ent) {
        if (!missingSince) missingSince = now;
        if (now - missingSince > 4000 && now - acceptedAt > 6000) endFight("target lost");
        return;
      }
      missingSince = 0;
      tickN++;
      const me = bot.entity.position;
      const eye = me.offset(0, 1.62, 0);
      const center = ent.position.offset(0, (ent.height || 1.8) * 0.5, 0);
      const dist = eye.distanceTo(center);
      const flat = Math.hypot(ent.position.x - me.x, ent.position.z - me.z);
      if (dist > stopRange) { endFight("too far"); return; }
      const onGround = bot.entity.onGround;
      const yVel = bot.entity.velocity ? bot.entity.velocity.y : 0;
      const held = bot.heldItem ? bot.heldItem.name : "";
      const comboOn = comboCfg.enabled !== false;

      // --- heal when low ---
      if (!comboBusy && now - lastEatAt > 2800 && bot.health > 0 && bot.health <= Number(comboCfg.eatBelow || 10)) {
        const crit = bot.health <= Number(comboCfg.enchantedBelow || 6);
        const apple = (crit && findItem(["enchanted_golden_apple"])) || findItem(["golden_apple"]) || findItem(["enchanted_golden_apple"]);
        if (apple) { lastEatAt = now; eatItem(apple); return; }
      }

      // --- mace smash bookkeeping ---
      let smashing = now < smashUntil;
      if (smashing) {
        if (!onGround) smashAirborne = true;
        if ((smashAirborne && onGround && now - smashStart > 600) || (!smashAirborne && now - smashStart > 1800)) {
          smashUntil = 0; smashing = false;
        }
      }
      // Start a new smash whenever a wind charge + mace are available.
      if (comboOn && comboCfg.mace !== false && !smashing && !comboBusy && onGround && dist <= Number(comboCfg.smashRange || 10) &&
          now - lastWindAt > Number(comboCfg.windCooldownMs || 2200)) {
        const mace = findItem(["mace"]);
        if (mace && findItem(["wind_charge"])) startSmash(mace);
      }

      // --- aiming ---
      if (!comboBusy) aimAt(center);

      // --- movement ---
      if (now > digUntil && fightMove.canDig) fightMove.canDig = false;
      if (mode === "far" && dist <= 3.8) mode = "close";
      else if (mode === "close" && dist > 5.2) mode = "far";
      const direct = smashing || now < manualUntil || mode === "close";
      if (direct) {
        if (goalForId !== null) { try { bot.pathfinder.setGoal(null); } catch (_) {} goalForId = null; }
        const wantForward = smashing ? flat > 0.8 : dist > 2.2;
        bot.setControlState("forward", wantForward);
        bot.setControlState("sprint", wantForward);
        let strafe = 0;
        if (now < manualUntil) strafe = manualStrafe;
        else if (!smashing && dist <= 3.0) {
          if (now > strafeUntil) { strafeDir = Math.random() < 0.5 ? -1 : 1; strafeUntil = now + 450 + Math.random() * 500; }
          strafe = strafeDir;
        }
        bot.setControlState("left", strafe < 0);
        bot.setControlState("right", strafe > 0);
        const blocked = bot.entity.isCollidedHorizontally;
        const higher = center.y > eye.y + 0.2 && flat < 2.5;
        bot.setControlState("jump", onGround && !smashing && (blocked || higher || now < manualUntil));
      } else if (goalForId !== ent.id) {
        clearControls();
        try {
          bot.pathfinder.setMovements(fightMove);
          bot.pathfinder.setGoal(new goals.GoalFollow(ent, 2), true);
          goalForId = ent.id;
        } catch (e) { log("[PlayerPvP] Chase goal error: " + e.message); }
      }

      // --- items ---
      if (comboOn && !comboBusy && !smashing) {
        if (comboCfg.enderPearl !== false && mode === "far" && dist >= 9 && dist <= 30 && now - lastPearlAt > Number(comboCfg.pearlCooldownMs || 6000)) {
          const pearl = findItem(["ender_pearl"]);
          if (pearl) { lastPearlAt = now; throwItem(pearl, ent.position.offset(0, 1 + dist * 0.12, 0), 140); return; }
        }
        const spear = comboCfg.spear === false ? null : findItem(SPEARS);
        if (spear && dist > 3.0 && dist <= 4.8 && now >= spearUntil) {
          spearUntil = now + 1200;
          bot.equip(spear, "hand").catch(() => {});
        } else if (now >= spearUntil && !/sword$/.test(held) && now - lastSwordAt > 900) {
          lastSwordAt = now;
          equipBestSword(bot).catch(() => {});
        }
      }
      if (smashing && held !== "mace" && !comboBusy) {
        const mace = findItem(["mace"]);
        if (mace) bot.equip(mace, "hand").catch(() => {});
      }

      // --- attacking ---
      if (comboBusy) return;
      if (smashing && held === "mace") {
        // Smash only while falling so the fall-damage bonus applies.
        if (!onGround && yVel < -0.06 && dist <= 4.4 && now - lastMaceHitAt > 350) {
          try { bot.attack(ent); } catch (_) {}
          lastMaceHitAt = now; lastHitAt = now; smashChain++;
          const maxChain = Number(comboCfg.maceChain || 5);
          smashUntil = smashChain >= maxChain ? now + 700 : Math.max(smashUntil, now + 2400);
        }
        return;
      }
      const reach = /spear$/.test(held) ? 4.5 : reachCfg;
      if (dist <= reach && now - lastHitAt >= swingCooldown(held)) {
        try { bot.attack(ent); } catch (_) {}
        lastHitAt = now;
      }
    });

    // ---- anti-stuck: jump / strafe / dig / escape item / re-roll position ----
    addInterval(() => {
      if (!currentTarget || !botState.connected || !bot.entity || !bot.__scarletPvpReady) { lastPos = null; return; }
      const ent = targetEntity();
      if (!ent) return;
      const now = Date.now();
      const p = bot.entity.position;
      if (!lastPos) { lastPos = p.clone(); lastPosAt = now; return; }
      if (now - lastPosAt < 1200) return;
      const moved = p.distanceTo(lastPos);
      lastPos = p.clone(); lastPosAt = now;
      const dist = p.distanceTo(ent.position);
      if (dist > 3.4 && moved < 0.3 && !comboBusy && now >= smashUntil) stuckCount++;
      else { stuckCount = 0; return; }
      log(`[Unstick] Stuck level ${stuckCount} (dist ${dist.toFixed(1)}).`);
      if (stuckCount === 1) {
        manualUntil = now + 1100; manualStrafe = 0;                       // plain jump-sprint at the target
      } else if (stuckCount === 2) {
        manualUntil = now + 1100; manualStrafe = Math.random() < 0.5 ? -1 : 1; // jump sideways
      } else if (stuckCount === 3) {
        digUntil = now + 7000; fightMove.canDig = true; goalForId = null; manualUntil = 0; // let pathfinder dig out
      } else if (stuckCount === 4 || stuckCount === 5) {
        const pearl = findItem(["ender_pearl"]);
        const wind = findItem(["wind_charge"]);
        if (pearl && dist >= 6) throwItem(pearl, ent.position.offset(0, 1 + dist * 0.12, 0), 140);
        else if (wind) throwItem(wind, p.offset(0, -1.6, 0), 120);
        manualUntil = now + 900; manualStrafe = Math.random() < 0.5 ? -1 : 1;
      } else if (stuckCount >= 8) {
        endFight("stuck for too long");
        runSpawnCycle(bot, "unstuck").catch(() => {});
      }
    }, 300);
  }


  // ============================================================
  // ARENA: accepts "/arena accept" requests and never touches the kit /
  // supply scripts while the bot is inside the PvP arena world.
  // ============================================================
  const arenaCfg = () => config.arena || {};
  const arenaWorlds = () => arenaCfg().worlds || ["pvp_small"];
  const DEFAULT_REQ = [
    "/arena\\s+accept",
    "(challeng|invit|duel|request|want).{0,60}arena",
    "arena.{0,60}(challeng|invit|duel|request)",
  ];
  const DEFAULT_END = [
    "arena.{0,40}(ended|over|finished|closed|complete)",
    "(match|duel|round).{0,30}(ended|over|finished|complete)",
    "you (won|lost)",
  ];
  let arenaTimers = [];
  let arenaLeftAt = 0;

  function resetArena() {
    arenaTimers.forEach(clearTimeout);
    arenaTimers = [];
    arena.pending = false;
    arena.active = false;
    arena.opponent = null;
    arena.since = 0;
    arena.from = null;
  }
  // True while the bot is (about to be) in the arena -> no /sm27, no /sm27supply.
  function worldIsArena() { return worldIn(tracker.cachedWorld(username, 10000), arenaWorlds()); }
  function arenaBlocksKit() { return arena.pending || arena.active || worldIsArena(); }

  const stripColors = (t) => String(t || "").replace(/§[0-9a-fk-or]/gi, "");
  const matchesAny = (list, text) => (list || []).some((p) => { try { return new RegExp(p, "i").test(text); } catch (_) { return false; } });
  const looksLikePlayerChat = (t) => /^\s*(\[[^\]]{1,24}\]\s*)*<?[A-Za-z0-9_]{3,16}(>|:|»)/.test(t);
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  function addressedToMe(text) {
    const me = username.toLowerCase();
    const lower = text.toLowerCase();
    if (lower.includes(me)) return true;
    if (arenaCfg().requireOwnName) return false;
    for (const t of teamLower) if (t !== me && lower.includes(t)) return false; // meant for another bot
    return true;
  }
  function findChallenger(bot, text) {
    for (const p of Object.values(bot.players || {})) {
      if (!p || !p.username) continue;
      const k = p.username.toLowerCase();
      if (k === username.toLowerCase() || teamLower.has(k)) continue;
      if (new RegExp("(^|[^a-z0-9_])" + escapeRe(k) + "($|[^a-z0-9_])", "i").test(text)) return p.username;
    }
    return null;
  }

  function resumeAfterArena(bot, runCycle) {
    if (!bot || !botState.connected) return;
    if (runCycle) {
      arenaTimers.push(setTimeout(() => {
        runSpawnCycle(bot, "arena-end").catch((e) => log("[Cycle] Arena-end sequence error: " + e.message));
      }, Number(arenaCfg().afterArenaDelayMs || 4000)));
    } else if (bot.__scarletPvpReady) {
      startTpaCycle(bot);
    } else if (!bot.__scarletCycleRunning) {
      runSpawnCycle(bot, "arena-resume").catch(() => {});
    }
  }

  function leaveArena(bot, reason, runCycle) {
    if (!arena.active && !arena.pending) return;
    log(`[Arena] Leaving arena mode (${reason}).`);
    resetArena();
    arenaLeftAt = Date.now();
    tracker.invalidate();
    if (runCycle !== false) bot.__scarletPvpReady = false; // no TPA until /spawn -> kit -> /rtp is done
    try { if (bot.__scarletPvpActive && bot.__scarletEndFight) bot.__scarletEndFight("left arena"); } catch (_) {}
    resumeAfterArena(bot, runCycle !== false);
  }

  async function arenaMaybeLeave(bot, reason, tries) {
    if (!arena.active || !botState.connected) return;
    if (tracker.enabled && (tries || 0) < 20) {
      // Still inside the arena world? Then wait for the server to move us out.
      const map = await tracker.refresh();
      const w = map && map.get(username.toLowerCase());
      if (arena.active && w && worldIn(w, arenaWorlds())) {
        if (!bot.__scarletPvpActive) arenaStartFight(bot, false);
        arenaTimers.push(setTimeout(() => arenaMaybeLeave(bot, reason, (tries || 0) + 1), 6000));
        return;
      }
    }
    leaveArena(bot, reason, true);
  }

  function arenaStartFight(bot, retry) {
    if (!arena.active || !bot.__scarletArenaFight || !bot.entity) return;
    let name = arena.opponent;
    const visible = (n) => { const p = n && bot.players && bot.players[n]; return !!(p && p.entity && p.entity.position); };
    if (!visible(name)) {
      // Opponent not known / not loaded yet: take the nearest real player.
      let best = null;
      for (const p of Object.values(bot.players || {})) {
        if (!p || !p.username || !p.entity || !p.entity.position) continue;
        if (teamLower.has(p.username.toLowerCase()) || p.username === bot.username) continue;
        const d = bot.entity.position.distanceTo(p.entity.position);
        if (d <= 80 && (!best || d < best.d)) best = { n: p.username, d };
      }
      name = best ? best.n : null;
    }
    if (name) { arena.opponent = name; bot.__scarletArenaFight(name); }
    else if (retry) arenaTimers.push(setTimeout(() => arenaStartFight(bot, true), 2000));
  }

  function enterArena(bot, why) {
    if (arena.active || !botState.connected) return;
    arenaTimers.forEach(clearTimeout);
    arenaTimers = [];
    arena.pending = false;
    arena.active = true;
    arena.since = Date.now();
    bot.__scarletTpa = null;
    claims.release(username);
    if (tpaCycle) { clearInterval(tpaCycle); tpaCycle = null; }
    tracker.invalidate();
    log(`[Arena] Inside the arena (${why}). Kit and supply scripts are OFF here.`);
    // Wear whatever the arena kit gave us (its own inventory, not the world one).
    arenaTimers.push(setTimeout(() => {
      equipAvailableArmor(bot).catch(() => {});
      equipBestSword(bot).catch(() => {});
      ensureOffhandTotem(bot).catch(() => {});
    }, 1200));
    arenaTimers.push(setTimeout(() => arenaStartFight(bot, true), 2000));
    arenaTimers.push(setTimeout(() => leaveArena(bot, "max match time reached", true), Number(arenaCfg().maxMatchMs || 600000)));
  }

  async function acceptArenaRequest(bot, challenger) {
    const cfg = arenaCfg();
    if (arena.pending || arena.active || !botState.connected || !bot.entity) return;
    arena.pending = true;
    arena.opponent = challenger;
    arena.since = Date.now();
    bot.__scarletTpa = null;
    claims.release(username);
    if (tpaCycle) { clearInterval(tpaCycle); tpaCycle = null; }
    log(`[Arena] Request${challenger ? " from " + challenger : ""} received - getting ready.`);
    try {
      if (bot.__scarletPvpActive && bot.__scarletEndFight) bot.__scarletEndFight("arena request");
      try { if (bot.pvp) bot.pvp.stop(); } catch (_) {}
      // Let a running /spawn -> kit -> /rtp cycle finish first (max 25 s).
      const t0 = Date.now();
      while (bot.__scarletCycleRunning && Date.now() - t0 < 25000) await cycleWait(500);
      if (!arena.pending || !botState.connected) return;
      // No kit / gear step here: the arena gives its own separate inventory.
      if (!arena.pending || !botState.connected) return;
      await cycleWait(Number(cfg.readyDelayMs || 800));
      arena.from = bot.entity.position.clone();
      const cmd = String(cfg.acceptCommand || "/arena accept").replace(/\{player\}/g, challenger || "").trim();
      bot.chat(cmd);
      log(`[Arena] Ready - sent ${cmd}`);
      arenaTimers.push(setTimeout(() => {
        if (arena.pending && !arena.active) {
          log("[Arena] No arena teleport after accepting - back to normal.");
          arena.pending = false;
          arena.opponent = null;
          resumeAfterArena(bot, false);
        }
      }, Number(cfg.enterWindowMs || 30000)));
    } catch (e) {
      log("[Arena] Accept failed: " + e.message);
      arena.pending = false;
      resumeAfterArena(bot, false);
    }
  }

  function arenaModule(bot) {
    const cfg = arenaCfg();
    if (cfg.enabled === false) return;

    bot.on("messagestr", (raw) => {
      try {
        const text = stripColors(raw).trim();
        if (!text || looksLikePlayerChat(text)) return;
        if (/arena/i.test(text)) log(`[Arena] Server message: ${text.slice(0, 160)}`);
        if (arena.active) {
          if (matchesAny(cfg.endPatterns || DEFAULT_END, text) && addressedToMe(text)) {
            arenaTimers.push(setTimeout(() => arenaMaybeLeave(bot, "arena ended (message)", 0), Number(cfg.afterArenaDelayMs || 4000)));
          }
          return;
        }
        if (arena.pending) return;
        if (!bot.__scarletPvpReady) return; // Do not accept PvP challenges until the ordered setup is complete.
        if (!matchesAny(cfg.requestPatterns || DEFAULT_REQ, text)) return;
        if (!addressedToMe(text)) return;
        acceptArenaRequest(bot, findChallenger(bot, text)).catch((e) => log("[Arena] Error: " + e.message));
      } catch (e) { log("[Arena] Message handler error: " + e.message); }
    });

    // A big teleport right after accepting = we are being moved into the arena.
    bot.on("forcedMove", () => {
      if (!arena.pending || !arena.from || !bot.entity) return;
      if (bot.entity.position.distanceTo(arena.from) < 8) return;
      enterArena(bot, "teleported after accepting");
    });

    // Fight over inside the arena -> wait for the server to move us out, then go back to normal.
    bot.__scarletArenaFightEnded = (why) => {
      if (!arena.active) return;
      arenaTimers.push(setTimeout(() => arenaMaybeLeave(bot, "fight ended: " + why, 0), Number(cfg.afterArenaDelayMs || 4000)));
    };

    // World watcher: notices arena entry/exit even when no request message was seen.
    addInterval(async () => {
      if (!tracker.enabled || !botState.connected || !bot.entity) return;
      const map = await tracker.refresh();
      if (!map || !botState.connected) return;
      const w = map.get(username.toLowerCase());
      if (!w) return;
      const inArenaWorld = worldIn(w, arenaWorlds());
      if (inArenaWorld && !arena.active && Date.now() - arenaLeftAt > 20000) enterArena(bot, "arena world detected");
      else if (!inArenaWorld && arena.active && Date.now() - arena.since > 15000) leaveArena(bot, "no longer in arena world", true);
    }, Number((config.worldTracker && config.worldTracker.watchMs) || 10000));
  }

  function createBot() {
    if (isReconnecting) {
      log("[Bot] Already reconnecting, skipping...");
      return;
    }

    // Cleanup previous bot properly to avoid ghost bots
    if (bot) {
      clearAllIntervals();
      try {
        bot.removeAllListeners();
        bot.end();
      } catch (e) {
        log("[Cleanup] Error ending previous bot:", e.message);
      }
      bot = null;
    }

    log(`[Bot] Creating bot instance...`);
    log(`[Bot] Connecting to ${config.server.ip}:${config.server.port}`);

    try {
      // FIX: use version:false to auto-detect server version so the bot can join any server.
      // If the user explicitly sets a version in settings.json it is still respected.
      const botVersion =
        config.server.version && config.server.version.trim() !== ""
          ? config.server.version
          : false;
      bot = mineflayer.createBot({
        username: username,
        password: config["bot-account"].password || undefined,
        auth: config["bot-account"].type,
        host: config.server.ip,
        port: config.server.port,
        version: botVersion,
        hideErrors: false,
        viewDistance: (config.server && config.server.viewDistance) || "short",
        checkTimeoutInterval: 600000,
      });

      bot.loadPlugin(pathfinder);
      bot.loadPlugin(pvpPlugin);
      authState = { registered: false, loggedIn: false, registerSent: false, loginSent: false };
      afterAuthCommandsStarted = false;
      attachAutoAuth(bot); // Attach before spawn so the first auth prompt is not missed.

      // Re-kit the bot after a Minecraft death/respawn. The server-side /sm27
      // Skript remains responsible for granting items only to ShadowMiner27.
      let rekitPending = false;
      bot.on("death", () => {
        bot.__scarletPvpReady = false;
        bot.__scarletDied = true;
        bot.__scarletEpoch = (bot.__scarletEpoch || 0) + 1;
        bot.__scarletTpa = null;
        bot.__scarletPvpActive = false;
        try { if (bot.pvp) bot.pvp.stop(); } catch (_) {}
        if (tpaCycle) { clearInterval(tpaCycle); tpaCycle = null; }
        rekitPending = true;
        log("[Rekit] Bot died; will request /sm27 after respawn.");
      });
      bot.on("respawn", () => {
        // "respawn" also fires on dimension changes - only restart the cycle after a real death.
        if (!bot.__scarletDied) return;
        bot.__scarletDied = false;
        rekitPending = false;
        bot.__scarletPvpReady = false;
        if (arena.active || arena.pending) {
          log("[Arena] Died - leaving arena mode, going back to normal.");
          resetArena();
          arenaLeftAt = Date.now();
          tracker.invalidate();
        }
        const tryCycle = (n) => {
          if (bot.__scarletCycleRunning && n < 12) { setTimeout(() => tryCycle(n + 1), 1500); return; }
          runSpawnCycle(bot, "respawn").catch(e => log("[Cycle] Respawn sequence error: " + e.message));
        };
        setTimeout(() => tryCycle(0), Number((config.utils && config.utils.respawnKitDelayMs) || 2500));
      });

      // FIX: connection timeout - end the old bot before reconnecting to avoid ghost bots
      clearBotTimeouts();
      connectionTimeoutId = setTimeout(() => {
        if (!botState.connected) {
          log("[Bot] Connection timeout - no spawn received");
          try {
            bot.removeAllListeners();
            bot.end();
          } catch (e) {
            /* ignore */
          }
          bot = null;
          scheduleReconnect();
        }
      }, 150000); // 150s - Aternos servers can take 90-120s to finish spawning a player

      // FIX: guard against spawn firing twice (can happen on some servers)
      let spawnHandled = false;

      bot.once("spawn", () => {
        if (spawnHandled) return;
        spawnHandled = true;

        clearBotTimeouts();
        botState.connected = true;
        botState.lastActivity = Date.now();
        botState.reconnectAttempts = 0;
        isReconnecting = false;

        log(
          `[Bot] [+] Successfully spawned on server! (Version: ${bot.version})`,
        );
        if (
          config.discord &&
          config.discord.events &&
          config.discord.events.connect
        ) {
          sendDiscordWebhook(
            `[+] **Connected** to \`${config.server.ip}\``,
            0x4ade80,
          );
        }

        // FIX: use bot.version (auto-detected) instead of config value so minecraft-data always matches
        const mcData = require("minecraft-data")(bot.version);
        const defaultMove = new Movements(bot, mcData);
        defaultMove.allowFreeMotion = false;
        defaultMove.canDig = false;
        defaultMove.liquidCost = 1000;
        defaultMove.fallDamageCost = 1000;

        initializeModules(bot, mcData, defaultMove);
        if (!(config.utils && config.utils["auto-auth"] && config.utils["auto-auth"].enabled)) { runSpawnCycle(bot, "spawn").catch(e => log("[Cycle] Spawn sequence error: " + e.message)); }

        // Attempt creative mode (only works if bot has OP and enabled in settings)
        setTimeout(() => {
          if (bot && botState.connected && config.server["try-creative"]) {
            bot.chat("/gamemode creative");
            log("[INFO] Attempted to set creative mode (requires OP)");
          }
        }, 3000);

        bot.on("messagestr", (message) => {
          if (
            message.includes("commands.gamemode.success.self") ||
            message.includes("Set own game mode to Creative Mode")
          ) {
            log("[INFO] Bot is now in Creative Mode.");
          }
        });
      });

      // FIX: 'kicked' fires before 'end'. Remove the scheduleReconnect from 'kicked'
      // so that 'end' is the single source of reconnect truth, preventing double-trigger.
      bot.on("kicked", (reason) => {
        // FIX: stringify reason if it's an object to make it readable in logs
        const kickReason =
          typeof reason === "object" ? JSON.stringify(reason) : reason;
        log(`[Bot] Kicked: ${kickReason}`);
        botState.connected = false;
        botState.errors.push({
          type: "kicked",
          reason: kickReason,
          time: Date.now(),
        });
        clearAllIntervals();

        const reasonStr = String(kickReason).toLowerCase();
        if (
          reasonStr.includes("throttl") ||
          reasonStr.includes("wait before reconnect") ||
          reasonStr.includes("too fast")
        ) {
          log(
            "[Bot] Throttle kick detected - will use extended reconnect delay",
          );
          botState.wasThrottled = true;
        }

        if (
          config.discord &&
          config.discord.events &&
          config.discord.events.disconnect
        ) {
          sendDiscordWebhook(`[!] **Kicked**: ${kickReason}`, 0xff0000);
        }
        // NOTE: do NOT call scheduleReconnect() here - 'end' will fire right after 'kicked' and handle it
      });

      // FIX: 'end' is the single reconnect trigger
      bot.on("end", (reason) => {
        log(`[Bot] Disconnected: ${reason || "Unknown reason"}`);
        botState.connected = false;
        clearAllIntervals();
        spawnHandled = false; // reset for next connection

        if (
          config.discord &&
          config.discord.events &&
          config.discord.events.disconnect
        ) {
          sendDiscordWebhook(
            `[-] **Disconnected**: ${reason || "Unknown"}`,
            0xf87171,
          );
        }

        // Reconnect unless this bot was stopped on purpose
        if (running) scheduleReconnect();
      });

      bot.on("error", (err) => {
        const msg = err.message || "";
        log(`[Bot] Error: ${msg}`);
        botState.errors.push({ type: "error", message: msg, time: Date.now() });
        // Don't reconnect on error - let 'end' event handle it
      });
    } catch (err) {
      log(`[Bot] Failed to create bot: ${err.message}`);
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (!running) return;
    clearBotTimeouts();

    // FIX: don't stack reconnect if already waiting
    if (isReconnecting) {
      log("[Bot] Reconnect already scheduled, skipping duplicate.");
      return;
    }

    isReconnecting = true;
    botState.reconnectAttempts++;

    const delay = getReconnectDelay();
    log(
      `[Bot] Reconnecting in ${delay / 1000}s (attempt #${botState.reconnectAttempts})`,
    );

    reconnectTimeoutId = setTimeout(() => {
      reconnectTimeoutId = null;
      isReconnecting = false;
      if (running) createBot();
    }, delay);
  }


  // ============================================================
  // MODULE INITIALIZATION
  // ============================================================
  function initializeModules(bot, mcData, defaultMove) {
    log("[Modules] Initializing all modules...");

    // Auto-auth is attached immediately after createBot() so first prompts are not missed.

    // ---------- CHAT MESSAGES ----------
    if (config.utils["chat-messages"] && config.utils["chat-messages"].enabled) {
      const messages = config.utils["chat-messages"].messages;
      if (config.utils["chat-messages"].repeat) {
        let i = 0;
        addInterval(() => {
          if (bot && botState.connected) {
            bot.chat(messages[i]);
            botState.lastActivity = Date.now();
            i = (i + 1) % messages.length;
          }
        }, config.utils["chat-messages"]["repeat-delay"] * 1000);
      } else {
        messages.forEach((msg, idx) => {
          setTimeout(() => {
            if (bot && botState.connected) bot.chat(msg);
          }, idx * 1000);
        });
      }
    }

    // ---------- MOVE TO POSITION ----------
    // FIX: only use position goal if circle-walk is NOT enabled (they fight over pathfinder)
    if (
      config.position &&
      config.position.enabled &&
      !(
        config.movement &&
        config.movement["circle-walk"] &&
        config.movement["circle-walk"].enabled
      )
    ) {
      bot.pathfinder.setMovements(defaultMove);
      bot.pathfinder.setGoal(
        new GoalBlock(config.position.x, config.position.y, config.position.z),
      );
      log("[Position] Navigating to configured position...");
    }

    // ---------- ANTI-AFK ----------
    if (config.utils["anti-afk"] && config.utils["anti-afk"].enabled) {
      // Arm swinging
      addInterval(
        () => {
          if (!bot || !botState.connected || !bot.__scarletPvpReady) return;
          try {
            bot.swingArm();
          } catch (e) {}
        },
        10000 + Math.floor(Math.random() * 50000),
      );

      // Hotbar cycling
      addInterval(
        () => {
          if (!bot || !botState.connected || !bot.__scarletPvpReady || bot.__scarletPvpActive) return;
          try {
            const slot = Math.floor(Math.random() * 9);
            bot.setQuickBarSlot(slot);
          } catch (e) {}
        },
        30000 + Math.floor(Math.random() * 90000),
      );

      // Teabagging
      addInterval(
        () => {
          if (
            !bot ||
            !botState.connected ||
            !bot.__scarletPvpReady ||
            bot.__scarletPvpActive ||
            typeof bot.setControlState !== "function"
          )
            return;
          if (Math.random() > 0.9) {
            let count = 2 + Math.floor(Math.random() * 4);
            const doTeabag = () => {
              if (count <= 0 || !bot || typeof bot.setControlState !== "function")
                return;
              try {
                bot.setControlState("sneak", true);
                setTimeout(() => {
                  if (bot && typeof bot.setControlState === "function")
                    bot.setControlState("sneak", false);
                  count--;
                  setTimeout(doTeabag, 150);
                }, 150);
              } catch (e) {}
            };
            doTeabag();
          }
        },
        120000 + Math.floor(Math.random() * 180000),
      );

      // FIX: micro-walk only when circle-walk is NOT running, to avoid interrupting pathfinder
      if (
        !(
          config.movement &&
          config.movement["circle-walk"] &&
          config.movement["circle-walk"].enabled
        )
      ) {
        addInterval(
          () => {
            if (
              !bot ||
              !botState.connected ||
              !bot.__scarletPvpReady ||
              typeof bot.setControlState !== "function"
            )
              return;
            try {
              const yaw = Math.random() * Math.PI * 2;
              bot.look(yaw, 0, true);
              bot.setControlState("forward", true);
              setTimeout(
                () => {
                  if (bot && typeof bot.setControlState === "function")
                    bot.setControlState("forward", false);
                },
                500 + Math.floor(Math.random() * 1500),
              );
              botState.lastActivity = Date.now();
            } catch (e) {
              log("[AntiAFK] Walk error:", e.message);
            }
          },
          120000 + Math.floor(Math.random() * 360000),
        );
      }

      if (config.utils["anti-afk"].sneak) {
        try {
          if (typeof bot.setControlState === "function")
            bot.setControlState("sneak", true);
        } catch (e) {}
      }
    }

    // ---------- MOVEMENT MODULES ----------
    // FIX: check top-level movement.enabled flag
    if (config.movement && config.movement.enabled !== false) {
      // FIX: circle-walk and random-jump both jump - only run one jumping mechanism
      // random-jump is skipped if anti-afk jump is handled elsewhere; we only use random-jump here
      if (
        config.movement["circle-walk"] &&
        config.movement["circle-walk"].enabled
      ) {
        startCircleWalk(bot, defaultMove);
      }
      // FIX: only run random-jump if circle-walk is NOT running (circle-walk also keeps bot moving)
      if (
        config.movement["random-jump"] &&
        config.movement["random-jump"].enabled &&
        !(
          config.movement["circle-walk"] && config.movement["circle-walk"].enabled
        )
      ) {
        startRandomJump(bot);
      }
      if (
        config.movement["look-around"] &&
        config.movement["look-around"].enabled
      ) {
        startLookAround(bot);
      }
    }

    // ---------- CUSTOM MODULES ----------
    // FIX: avoidMobs AND combatModule conflict - if combat is enabled, don't run avoidMobs at the same time
    if (config.modules.avoidMobs && !config.modules.combat) {
      avoidMobs(bot);
    }
    if (config.modules.combat) {
      combatModule(bot, mcData);
    }
    if (config.modules.playerPvp) {
      playerPvpModule(bot);
      resupplyModule(bot);
      arenaModule(bot);
    }
    if (config.modules.beds) {
      bedModule(bot, mcData);
    }
    if (config.modules.chat) {
      chatModule(bot);
    }

    log("[Modules] All modules initialized!");
  }

  // ============================================================
  // MOVEMENT HELPERS
  // ============================================================
  function startCircleWalk(bot, defaultMove) {
    const radius = config.movement["circle-walk"].radius;
    let angle = 0;
    let lastPathTime = 0;

    addInterval(() => {
      if (!bot || !botState.connected || !bot.__scarletPvpReady || bot.__scarletPvpActive) return;
      const now = Date.now();
      if (now - lastPathTime < 2000) return;
      lastPathTime = now;
      try {
        const x = bot.entity.position.x + Math.cos(angle) * radius;
        const z = bot.entity.position.z + Math.sin(angle) * radius;
        bot.pathfinder.setMovements(defaultMove);
        bot.pathfinder.setGoal(
          new GoalBlock(
            Math.floor(x),
            Math.floor(bot.entity.position.y),
            Math.floor(z),
          ),
        );
        angle += Math.PI / 4;
        botState.lastActivity = Date.now();
      } catch (e) {
        log("[CircleWalk] Error:", e.message);
      }
    }, config.movement["circle-walk"].speed);
  }

  function startRandomJump(bot) {
    addInterval(() => {
      if (
        !bot ||
        !botState.connected ||
        !bot.__scarletPvpReady ||
        bot.__scarletPvpActive ||
        typeof bot.setControlState !== "function"
      )
        return;
      try {
        bot.setControlState("jump", true);
        setTimeout(() => {
          if (bot && typeof bot.setControlState === "function")
            bot.setControlState("jump", false);
        }, 300);
        botState.lastActivity = Date.now();
      } catch (e) {
        log("[RandomJump] Error:", e.message);
      }
    }, config.movement["random-jump"].interval);
  }

  function startLookAround(bot) {
    addInterval(() => {
      if (!bot || !botState.connected || !bot.__scarletPvpReady || bot.__scarletPvpActive) return;
      try {
        const yaw = Math.random() * Math.PI * 2 - Math.PI;
        const pitch = (Math.random() * Math.PI) / 2 - Math.PI / 4;
        bot.look(yaw, pitch, false);
        botState.lastActivity = Date.now();
      } catch (e) {
        log("[LookAround] Error:", e.message);
      }
    }, config.movement["look-around"].interval);
  }

  // ============================================================
  // CUSTOM MODULES
  // ============================================================

  // Avoid mobs/players
  // FIX: e.username only exists on players; use e.name for mobs - now handled properly
  function avoidMobs(bot) {
    const safeDistance = 5;
    addInterval(() => {
      if (
        !bot ||
        !botState.connected ||
        typeof bot.setControlState !== "function"
      )
        return;
      try {
        const entities = Object.values(bot.entities).filter(
          (e) =>
            e.type === "mob" ||
            (e.type === "player" && e.username !== bot.username),
        );
        for (const e of entities) {
          if (!e.position) continue;
          const distance = bot.entity.position.distanceTo(e.position);
          if (distance < safeDistance) {
            bot.setControlState("back", true);
            setTimeout(() => {
              if (bot && typeof bot.setControlState === "function")
                bot.setControlState("back", false);
            }, 500);
            break;
          }
        }
      } catch (e) {
        log("[AvoidMobs] Error:", e.message);
      }
    }, 2000);
  }

  // Combat module
  // FIX: attack cooldown for 1.9+ (600ms minimum between attacks)
  // FIX: lock onto a target for multiple ticks instead of randomly switching every tick
  // FIX: autoEat - use i.foodPoints directly (mineflayer item property) instead of broken mcData lookup
  function combatModule(bot, mcData) {
    let lastMobAttack = 0;
    let mobTarget = null;
    let eating = false;
    let healing = false;
    let lastConsume = 0;

    // Chase and attack nearby hostile mobs using the same pathing PvP controller.
    bot.on("physicsTick", () => {
      if (!bot || !botState.connected || !bot.__scarletPvpReady || !bot.entity || bot.__scarletPvpActive || !config.combat["attack-mobs"]) return;
      const now = Date.now();
      if (mobTarget && (!bot.entities[mobTarget.id] || !mobTarget.position || bot.entity.position.distanceTo(mobTarget.position) > 16)) {
        try { if (bot.pvp) bot.pvp.stop(); } catch (_) {}
        mobTarget = null;
      }
      if (!mobTarget) {
        const mobs = Object.values(bot.entities).filter(e => e && e.type === "mob" && e.position && e.isValid !== false &&
          !/armor_stand|villager|wandering_trader|iron_golem|snow_golem|allay|bee|cat|cow|chicken|pig|sheep|horse|wolf|fox|parrot|turtle|axolotl|frog|camel|sniffer/.test(e.name || "") &&
          bot.entity.position.distanceTo(e.position) <= 12).sort((a,b) => bot.entity.position.distanceTo(a.position)-bot.entity.position.distanceTo(b.position));
        mobTarget = mobs[0] || null;
      }
      if (mobTarget && now - lastMobAttack > 900) {
        lastMobAttack = now;
        equipBestSword(bot).finally(() => {
          try { if (!bot.__scarletPvpActive && bot.pvp && mobTarget) bot.pvp.attack(mobTarget); }
          catch (e) { log("[Combat] Mob attack error: " + e.message); }
        });
      }
    });

    // Eat ordinary food when hunger is low; use enchanted golden apples when health is low.
    bot.on("health", async () => {
      if (!bot || !bot.inventory || eating || healing || Date.now() - lastConsume < 1800) return;
      const items = bot.inventory.items();
      const gapple = items.find(i => i.name === "enchanted_golden_apple") || items.find(i => i.name === "golden_apple");
      try {
        if (bot.health <= 10 && gapple) {
          healing = true; lastConsume = Date.now();
          await bot.equip(gapple, "hand"); await bot.consume();
          log("[AutoEat] Used golden apple for low health.");
        } else if (bot.food <= 17) {
          const food = items.find(i => i.foodPoints && i.foodPoints > 0 && !/golden_apple/.test(i.name));
          if (food) {
            eating = true; lastConsume = Date.now();
            await bot.equip(food, "hand"); await bot.consume();
            log("[AutoEat] Ate " + food.name + ".");
          }
        }
      } catch (e) { log("[AutoEat] Consume failed: " + e.message); }
      finally { eating = false; healing = false; }
    });
  }

  // Bed module
  // FIX: bot.isSleeping can be stale; use a local isTryingToSleep guard to prevent double-sleep errors
  // FIX: place-night was false in default settings - documentation note added
  function bedModule(bot, mcData) {
    let isTryingToSleep = false;

    addInterval(async () => {
      if (!bot || !botState.connected) return;
      if (!config.beds["place-night"]) return; // FIX: check flag (was always skipping before)

      try {
        const isNight =
          bot.time.timeOfDay >= 12500 && bot.time.timeOfDay <= 23500;

        // FIX: use local guard instead of stale bot.isSleeping
        if (isNight && !isTryingToSleep) {
          const bedBlock = bot.findBlock({
            matching: (block) => block.name.includes("bed"),
            maxDistance: 8,
          });

          if (bedBlock) {
            isTryingToSleep = true;
            try {
              await bot.sleep(bedBlock);
              log("[Bed] Sleeping...");
            } catch (e) {
              // Can't sleep - maybe not night enough or monsters nearby
            } finally {
              isTryingToSleep = false;
            }
          }
        }
      } catch (e) {
        isTryingToSleep = false;
        log("[Bed] Error:", e.message);
      }
    }, 10000);
  }

  // Chat module
  // FIX: wire up discord.events.chat flag
  function chatModule(bot) {
    bot.on("chat", (username, message) => {
      if (!bot || username === bot.username) return;

      try {
        // FIX: send chat events to Discord if enabled
        if (
          config.discord &&
          config.discord.enabled &&
          config.discord.events &&
          config.discord.events.chat
        ) {
          sendDiscordWebhook(`💬 **${username}**: ${message}`, 0x7289da);
        }

        if (config.chat && config.chat.respond && helpers.primary) {
          const lowerMsg = message.toLowerCase();
          if (lowerMsg.includes("hello") || lowerMsg.includes("hi")) {
            bot.chat(`Hello, ${username}!`);
          }
          if (message.startsWith("!tp ")) {
            const target = message.split(" ")[1];
            if (target) bot.chat(`/tp ${target}`);
          }
        }
      } catch (e) {
        log("[Chat] Error:", e.message);
      }
    });
  }


  // ---------- public API used by index.js ----------
  function start() {
    if (running) return false;
    running = true;
    startupNotified = false;
    if (startupRetryTimer) { clearTimeout(startupRetryTimer); startupRetryTimer = null; }
    isReconnecting = false;
    botState.startTime = Date.now();
    createBot();
    return true;
  }
  function stop() {
    if (!running) return false;
    running = false;
    clearBotTimeouts();
    if (startupRetryTimer) { clearTimeout(startupRetryTimer); startupRetryTimer = null; }
    clearAllIntervals();
    botState.connected = false;
    isReconnecting = false;
    if (bot) {
      try { bot.removeAllListeners(); bot.end(); } catch (_) {}
      bot = null;
    }
    log("[Control] Stopped");
    return true;
  }
  // Called after an uncaught exception: only revive this bot if it is down.
  function recover() {
    if (!running || botState.connected || isReconnecting) return;
    clearAllIntervals();
    scheduleReconnect();
  }
  function isOnline() { return !!(running && botState.connected && bot); }
  // Ask the server's world-tracker script for "name=world;" pairs.
  function queryWorlds(command, prefix, timeout) {
    return new Promise((resolve) => {
      const b = bot;
      if (!b || !botState.connected || typeof b.chat !== "function") return resolve(null);
      let done = false;
      let timer = null;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { b.removeListener("messagestr", onMsg); } catch (_) {}
        resolve(v);
      };
      const onMsg = (raw) => {
        const text = String(raw || "").replace(/§[0-9a-fk-or]/gi, "");
        const i = text.indexOf(prefix);
        if (i < 0) return;
        const map = new Map();
        for (const part of text.slice(i + prefix.length).split(";")) {
          const [n, w] = part.split("=");
          if (n && w) map.set(n.trim().toLowerCase(), w.trim().toLowerCase());
        }
        finish(map);
      };
      timer = setTimeout(() => finish(null), timeout);
      b.on("messagestr", onMsg);
      try { b.chat(command); } catch (_) { finish(null); }
    });
  }
  function status() {
    return {
      name: username,
      running,
      connected: botState.connected,
      uptime: Math.floor((Date.now() - botState.startTime) / 1000),
      reconnectAttempts: botState.reconnectAttempts,
      coords: bot && bot.entity ? bot.entity.position : null,
      health: bot && typeof bot.health === "number" ? bot.health : null,
      fighting: !!(bot && bot.__scarletPvpActive),
      arena: arena.active ? "active" : arena.pending ? "pending" : null,
      world: tracker.cachedWorld(username, 120000),
    };
  }
  function chat(msg) {
    if (!bot || !botState.connected || typeof bot.chat !== "function") return false;
    bot.chat(msg);
    return true;
  }

  return { name: username, start, stop, recover, status, chat, isOnline, queryWorlds };
}

module.exports = { createInstance };
