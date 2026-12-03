SCARLET SMP - SEQUENTIAL BOT FLOW FIX

What changed:
1. Bots no longer connect on a fixed timer in parallel. Bot 2 starts only after Bot 1 has spawned, authenticated, completed its command sequence, and become PvP-ready. The same applies to the remaining bots.
2. Initial command order is now:
   /spawn -> armor kit command (/sm27) -> optional news command (/news) -> /rtp -> optional after-RTP command -> equip gear -> start /tpa player requests.
3. Anti-AFK movement, circle-walk/random-jump, mob combat, and arena-request acceptance are held until the post-auth setup finishes. This prevents bots from wandering/acting in the lobby during login/setup.
4. Arena requests continue to use the configured accept command (currently /arena accept) and only become eligible after setup is complete.
5. Failed initial setup is retried before the next bot is allowed to join.

IMPORTANT SETTINGS:
- settings.json is JSON, not YAML. Keep it as settings.json.
- utils.newsCommand is currently set to /news. Change it if your server uses a different command.
- utils.afterRtpCommand is intentionally blank because the extra command you mentioned after RTP was not specified. Put the exact command there, e.g. "/warp pvp" only if that is genuinely the command your server expects.
- utils.kitCommand remains /sm27; requestKit=true makes the armor-kit command run in the sequence for each bot.
- playerPvp.tpaCommand remains /tpa {player}; arena.acceptCommand remains /arena accept.
- joinStaggerMs is now the pause AFTER a bot completes setup, not the time between raw connection attempts.

Validation performed:
- node --check index.js
- node --check botInstance.js
- settings.json parsed successfully

Install by replacing the corresponding project files with the files in this archive, then run npm install (if dependencies are not already installed) and npm start.
