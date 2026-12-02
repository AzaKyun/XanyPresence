import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import RPC from 'discord-rpc';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.XANY_DATA_DIR || __dirname;
if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
const configPath = resolve(dataDir, 'config.json');
const publicHtmlPath = resolve(__dirname, 'public', 'index.html');
const bundledSmtcPath = resolve(__dirname, 'smtc.ps1');
const smtcScript = resolve(dataDir, 'smtc.ps1');
try {
  writeFileSync(smtcScript, readFileSync(bundledSmtcPath, 'utf8'), 'utf8');
} catch {}

const DEFAULT_CONFIG = {
  discordClientId: '',
  port: 3550,
  enabled: true,
  mode: 'custom',
  activityType: 0,
  mediaSource: 'all',
  minUpdateIntervalMs: 2500,
  showProgressBar: true,
  pauseWhenNotPlaying: true,
  lyricPrefix: '🎤 ',
  trackPrefix: '🎵 ',
  noLyricFallback: 'Esta mierda no tiene letrazzz',
  buttons: [],
  previewProfile: { name: '', handle: '', avatar: '', banner: '' },
  custom: {
    details: '🎵 {cancion}',
    state: '🎤 {letra}',
    largeImageKey: '',
    largeImageText: '',
    smallImageKey: '',
    smallImageText: '',
    showTimer: true,
    buttons: [],
  },
};

let config = existsSync(configPath)
  ? { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(configPath, 'utf8')) }
  : { ...DEFAULT_CONFIG };
if (!existsSync(configPath)) {
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}

function saveConfigToFile(newConfig) {
  config = {
    ...config,
    ...newConfig,
    previewProfile: {
      ...(config.previewProfile || {}),
      ...(newConfig.previewProfile || {}),
    },
    custom: {
      ...(config.custom || {}),
      ...(newConfig.custom || {}),
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}

const trackCache = new Map();
const appMetadataCache = new Map();
const sseClients = new Set();
let customStartTime = Date.now();

function getSpotifyState() {
  const source = ['all', 'spotify', 'youtube', 'soundcloud', 'applemusic', 'browser'].includes(config.mediaSource) ? config.mediaSource : 'all';
  return new Promise((resolvePromise) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', smtcScript, '-Source', source],
      { timeout: 3000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        if (err || !stdout) return resolvePromise({ playing: false });
        try {
          resolvePromise(JSON.parse(stdout.trim()));
        } catch {
          resolvePromise({ playing: false });
        }
      }
    );
  });
}

function parseLrc(lrcText) {
  if (!lrcText) return [];
  const lines = [];
  const regex = /\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)/;
  for (const raw of lrcText.split('\n')) {
    const m = raw.match(regex);
    if (!m) continue;
    const min = parseInt(m[1], 10);
    const sec = parseInt(m[2], 10);
    const ms = parseInt(m[3].padEnd(3, '0'), 10);
    const text = m[4].trim();
    if (text) {
      lines.push({ timeSec: min * 60 + sec + ms / 1000, text });
    }
  }
  return lines.sort((a, b) => a.timeSec - b.timeSec);
}

function parseCleanTrackInfo(rawArtist, rawTitle) {
  let cleanTitle = String(rawTitle || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((official\s*(music\s*)?(video|audio|lyric\s*video|visualizer)|lyrics?|audio|hd|4k|mv|remastered[^)]*|feat\.?[^)]*|ft\.?[^)]*)\)/gi, ' ')
    .replace(/\|.*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let cleanArtist = String(rawArtist || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  const dashMatch = cleanTitle.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch) {
    const left = dashMatch[1].trim();
    const right = dashMatch[2].trim();
    if (cleanArtist && right.toLowerCase().includes(cleanArtist.toLowerCase())) {
      cleanTitle = left;
    } else {
      cleanArtist = left;
      cleanTitle = right;
    }
  }

  return { cleanArtist, cleanTitle };
}

async function fetchTrackAssets(artist, title, album) {
  const key = `${artist}::${title}`.toLowerCase();
  if (trackCache.has(key)) return trackCache.get(key);

  const { cleanArtist, cleanTitle } = parseCleanTrackInfo(artist, title);
  let coverUrl = 'spotify';
  let lyrics = [];

  try {
    const q = encodeURIComponent(`${cleanArtist} ${cleanTitle}`.trim());
    const itunesRes = await fetch(`https://itunes.apple.com/search?term=${q}&media=music&limit=1`);
    if (itunesRes.ok) {
      const data = await itunesRes.json();
      if (data.results?.[0]?.artworkUrl100) {
        coverUrl = data.results[0].artworkUrl100.replace('100x100bb', '600x600bb');
      }
    }
  } catch {}

  const headers = { 'User-Agent': 'XanyPresence/1.0' };
  try {
    const url = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(cleanArtist)}&track_name=${encodeURIComponent(cleanTitle)}${
      album ? `&album_name=${encodeURIComponent(album)}` : ''
    }`;
    const lrcRes = await fetch(url, { headers });
    if (lrcRes.ok) {
      const lrcData = await lrcRes.json();
      if (lrcData?.syncedLyrics) {
        lyrics = parseLrc(lrcData.syncedLyrics);
      }
    }
  } catch {}

  if (lyrics.length === 0 && cleanTitle) {
    try {
      const searchQ = encodeURIComponent(`${cleanArtist} ${cleanTitle}`.trim());
      const searchRes = await fetch(`https://lrclib.net/api/search?q=${searchQ}`, { headers });
      if (searchRes.ok) {
        const list = await searchRes.json();
        const match = Array.isArray(list) ? list.find((item) => item?.syncedLyrics) : null;
        if (match?.syncedLyrics) {
          lyrics = parseLrc(match.syncedLyrics);
        }
      }
    } catch {}
  }

  const result = { coverUrl, lyrics };
  if (trackCache.size >= 200) {
    const oldestKey = trackCache.keys().next().value;
    if (oldestKey) trackCache.delete(oldestKey);
  }
  trackCache.set(key, result);
  return result;
}

async function fetchAppMetadata(clientId) {
  if (!clientId || !/^\d{15,22}$/.test(clientId)) return null;
  if (appMetadataCache.has(clientId)) return appMetadataCache.get(clientId);

  const meta = { id: clientId, name: null, iconUrl: null, assets: {} };
  try {
    const res = await fetch(`https://discord.com/api/v10/applications/${clientId}/rpc`);
    if (res.ok) {
      const data = await res.json();
      meta.name = data.name || null;
      if (data.icon) {
        meta.iconUrl = `https://cdn.discordapp.com/app-icons/${clientId}/${data.icon}.png?size=256`;
      }
    }
  } catch {}

  try {
    const res = await fetch(`https://discord.com/api/v10/oauth2/applications/${clientId}/assets`);
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list)) {
        for (const asset of list) {
          if (asset?.name && asset?.id) {
            meta.assets[asset.name] = `https://cdn.discordapp.com/app-assets/${clientId}/${asset.id}.png?size=512`;
          }
        }
      }
    }
  } catch {}

  appMetadataCache.set(clientId, meta);
  return meta;
}

function getCurrentLyric(lyrics, positionSec) {
  if (!lyrics || lyrics.length === 0) return null;
  let current = null;
  for (const line of lyrics) {
    if (line.timeSec <= positionSec + 0.3) {
      current = line.text;
    } else {
      break;
    }
  }
  return current;
}

function formatDiscordUser(user) {
  if (!user) return null;
  let avatarUrl = null;
  if (user.id && user.avatar) {
    const ext = user.avatar.startsWith('a_') ? 'gif' : 'png';
    avatarUrl = `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=256`;
  } else if (user.id) {
    try {
      const index = Number((BigInt(user.id) >> 22n) % 6n);
      avatarUrl = `https://cdn.discordapp.com/embed/avatars/${index}.png`;
    } catch {}
  }

  let bannerUrl = null;
  if (user.id && user.banner) {
    const ext = user.banner.startsWith('a_') ? 'gif' : 'png';
    bannerUrl = `https://cdn.discordapp.com/banners/${user.id}/${user.banner}.${ext}?size=600`;
  }

  return {
    id: user.id || null,
    username: user.username || null,
    globalName: user.global_name || user.username || null,
    avatarUrl,
    bannerUrl,
    accentColor: typeof user.accent_color === 'number' ? `#${user.accent_color.toString(16).padStart(6, '0')}` : null,
    premiumType: user.premium_type || 0,
    publicFlags: user.public_flags ?? user.flags ?? 0,
  };
}

let rpc = null;
let rpcReady = false;
let connectedUser = null;
let currentAppMeta = null;
let lastSentKey = '';
let lastUpdateAt = 0;
let currentActivity = null;
let latestSpotifyState = { playing: false, sampledAt: Date.now() };
let tickInFlight = false;
let lastBroadcastSignature = '';

function buildPublicState() {
  return {
    serverTime: Date.now(),
    config,
    discord: {
      connected: rpcReady,
      clientId: config.discordClientId,
      user: connectedUser,
      app: currentAppMeta,
    },
    spotify: latestSpotifyState,
    activity: currentActivity,
    customStartTime,
  };
}

function broadcastState(force = false) {
  if (sseClients.size === 0) return;
  const payload = buildPublicState();
  const sig = JSON.stringify({
    config: payload.config,
    discord: payload.discord,
    playing: payload.spotify?.playing,
    title: payload.spotify?.title,
    artist: payload.spotify?.artist,
    lyric: payload.spotify?.currentLyric,
    pos: Math.floor((payload.spotify?.positionSec || 0) * 2),
    dur: payload.spotify?.durationSec,
    activity: payload.activity,
    customStartTime: payload.customStartTime,
  });

  if (!force && sig === lastBroadcastSignature) return;
  lastBroadcastSignature = sig;

  const frame = `event: state\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

async function refreshAppMetadata(clientId) {
  currentAppMeta = await fetchAppMetadata(clientId);
  broadcastState(true);
}

async function connectRpc() {
  if (rpc) {
    try {
      await rpc.destroy();
    } catch {}
  }

  rpcReady = false;
  connectedUser = null;
  broadcastState(true);

  if (!config.discordClientId || config.discordClientId === 'PEGA_AQUI_TU_CLIENT_ID') {
    console.log('⚠️ Esperando a que configures un Discord Client ID en el panel web...');
    return;
  }

  void refreshAppMetadata(config.discordClientId);

  rpc = new RPC.Client({ transport: 'ipc' });

  rpc.on('ready', () => {
    rpcReady = true;
    connectedUser = formatDiscordUser(rpc.user);
    console.log('✅ Conectado a Discord Rich Presence con Client ID:', config.discordClientId);
    broadcastState(true);
    void tick(true);
  });

  rpc.on('disconnected', () => {
    rpcReady = false;
    connectedUser = null;
    console.log('⚠️ Conexión con Discord perdida. Reintentando en 5s...');
    broadcastState(true);
    setTimeout(() => void connectRpc(), 5000);
  });

  try {
    await rpc.login({ clientId: config.discordClientId });
  } catch {
    console.log('⏳ Esperando a que Discord esté abierto en tu computadora...');
    setTimeout(() => void connectRpc(), 5000);
  }
}

function sanitizeButtons(buttons) {
  if (!Array.isArray(buttons)) return undefined;
  const filtered = buttons
    .filter((b) => b && b.label && b.url)
    .slice(0, 2)
    .map((b) => {
      const rawUrl = String(b.url).trim();
      const normalizedUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
      return { label: String(b.label).trim().slice(0, 32), url: normalizedUrl };
    })
    .filter((b) => {
      try {
        const u = new URL(b.url);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    });
  return filtered.length > 0 ? filtered : undefined;
}

const VALID_ACTIVITY_TYPES = new Set([0, 2, 3, 5]);
function getActivityType() {
  const t = Number(config.activityType);
  return VALID_ACTIVITY_TYPES.has(t) ? t : 0;
}

async function sendRpcActivity(activity) {
  const payload = {
    type: getActivityType(),
    details: activity.details,
    state: activity.state,
    instance: !!activity.instance,
  };
  if (activity.startTimestamp || activity.endTimestamp) {
    payload.timestamps = {
      start: activity.startTimestamp,
      end: activity.endTimestamp,
    };
  }
  if (
    activity.largeImageKey ||
    activity.largeImageText ||
    activity.smallImageKey ||
    activity.smallImageText
  ) {
    payload.assets = {
      large_image: activity.largeImageKey,
      large_text: activity.largeImageText,
      small_image: activity.smallImageKey,
      small_text: activity.smallImageText,
    };
  }
  if (activity.buttons) {
    payload.buttons = activity.buttons;
  }
  return rpc.request('SET_ACTIVITY', {
    pid: process.pid,
    activity: payload,
  });
}

async function tick(force = false) {
  if (tickInFlight && !force) return;
  tickInFlight = true;

  try {
    if (config.enabled === false) {
      if (rpcReady && rpc && lastSentKey !== 'CLEARED') {
        await rpc.clearActivity().catch(() => {});
        lastSentKey = 'CLEARED';
        currentActivity = null;
      }
      broadcastState();
      return;
    }

    const now = Date.now();
    const minInterval = Math.max(1500, Number(config.minUpdateIntervalMs) || 2500);

    // MODO CUSTOM
    if (config.mode === 'custom') {
      const custom = config.custom || {};
      let rawDetails = custom.details ? String(custom.details) : '';
      let rawState = custom.state ? String(custom.state) : '';

      const usesSpotifyVars = /\{(letra|cancion|artista|album)\}/i.test(`${rawDetails} ${rawState}`);
      if (usesSpotifyVars) {
        const spState = await getSpotifyState();
        const sampledAt = Date.now();
        latestSpotifyState = { ...spState, sampledAt };

        if (spState.playing && spState.title) {
          const assets = await fetchTrackAssets(spState.artist || '', spState.title || '', spState.album || '');
          const lyricLine = getCurrentLyric(assets.lyrics, spState.positionSec || 0);
          latestSpotifyState.coverUrl = assets.coverUrl;
          latestSpotifyState.currentLyric = lyricLine;

          const noLyricText = config.noLyricFallback ? String(config.noLyricFallback).trim() : '';
          const replaceVars = (str) =>
            str
              .replace(/\{letra\}/gi, lyricLine || noLyricText || spState.title || '')
              .replace(/\{cancion\}/gi, spState.title || '')
              .replace(/\{artista\}/gi, spState.artist || '')
              .replace(/\{album\}/gi, spState.album || '');

          rawDetails = replaceVars(rawDetails);
          rawState = replaceVars(rawState);
        } else {
          latestSpotifyState.currentLyric = null;
          const clearVars = (str) =>
            str
              .replace(/\{letra\}/gi, 'Spotify en pausa')
              .replace(/\{cancion\}/gi, 'Sin reproducción')
              .replace(/\{artista\}/gi, '')
              .replace(/\{album\}/gi, '');

          rawDetails = clearVars(rawDetails);
          rawState = clearVars(rawState);
        }
      }

      const activity = {
        details: rawDetails ? rawDetails.slice(0, 128) : undefined,
        state: rawState ? rawState.slice(0, 128) : undefined,
        largeImageKey: custom.largeImageKey || undefined,
        largeImageText: custom.largeImageText ? String(custom.largeImageText).slice(0, 128) : undefined,
        smallImageKey: custom.smallImageKey || undefined,
        smallImageText: custom.smallImageText ? String(custom.smallImageText).slice(0, 128) : undefined,
        instance: false,
      };

      if (custom.showTimer) {
        activity.startTimestamp = customStartTime;
      }

      const btns = sanitizeButtons(custom.buttons);
      if (btns) activity.buttons = btns;

      if (!rpcReady || !rpc) {
        currentActivity = activity;
        broadcastState();
        return;
      }

      const sendKey = JSON.stringify({ ...activity, type: getActivityType() });
      if (sendKey === lastSentKey && !force) {
        broadcastState();
        return;
      }
      if (now - lastUpdateAt < minInterval && !force) {
        broadcastState();
        return;
      }

      try {
        await sendRpcActivity(activity);
        lastSentKey = sendKey;
        lastUpdateAt = now;
        currentActivity = activity;
        console.log('🎮 [Custom] Presencia actualizada:', activity.details || activity.state);
        broadcastState(true);
      } catch (e) {
        console.error('Error al enviar actividad personalizada:', e?.message || e);
      }
      return;
    }

    // MODO SPOTIFY
    const state = await getSpotifyState();
    const sampledAt = Date.now();
    latestSpotifyState = { ...state, sampledAt };

    if (!state.playing || !state.title) {
      latestSpotifyState.currentLyric = null;
      if (config.pauseWhenNotPlaying) {
        currentActivity = null;
        if (rpcReady && rpc && lastSentKey !== 'CLEARED') {
          await rpc.clearActivity().catch(() => {});
          lastSentKey = 'CLEARED';
        }
      }
      broadcastState();
      return;
    }

    const assets = await fetchTrackAssets(state.artist || '', state.title || '', state.album || '');
    const lyricLine = getCurrentLyric(assets.lyrics, state.positionSec || 0);

    latestSpotifyState.coverUrl = assets.coverUrl;
    latestSpotifyState.currentLyric = lyricLine;

    const detailsText = lyricLine
      ? `${config.lyricPrefix ?? '🎤 '}${lyricLine}`.slice(0, 128)
      : `${config.trackPrefix ?? '🎵 '}${state.title}`.slice(0, 128);
    const stateText = `${state.title} — ${state.artist}`.slice(0, 128);

    const activity = {
      details: detailsText,
      state: stateText,
      largeImageKey: assets.coverUrl,
      largeImageText: (state.album || state.title || 'Spotify').slice(0, 128),
      instance: false,
    };

    if (config.showProgressBar && state.durationSec > 0) {
      const startMs = sampledAt - Math.round((state.positionSec || 0) * 1000);
      const endMs = startMs + Math.round(state.durationSec * 1000);
      activity.startTimestamp = startMs;
      activity.endTimestamp = endMs;
    }

    const btns = sanitizeButtons(config.buttons);
    if (btns) activity.buttons = btns;

    if (!rpcReady || !rpc) {
      currentActivity = activity;
      broadcastState();
      return;
    }

    const sendKey = `${getActivityType()}|${detailsText}|${stateText}|${config.showProgressBar}|${JSON.stringify(btns || [])}`;
    if (sendKey === lastSentKey && !force) {
      broadcastState();
      return;
    }
    if (now - lastUpdateAt < minInterval && !force) {
      broadcastState();
      return;
    }

    try {
      await sendRpcActivity(activity);
      lastSentKey = sendKey;
      lastUpdateAt = now;
      currentActivity = activity;
      console.log(`🎶 [Spotify] ${state.title} | ${lyricLine || '(sin letra sincronizada)'}`);
      broadcastState(true);
    } catch (e) {
      console.error('Error al enviar actividad de Spotify:', e?.message || e);
    }
  } finally {
    tickInFlight = false;
  }
}

// Servidor Web Local para el Panel de Control
function startWebServer(listenPort = Number(config.port) || 3550) {
  return new Promise((resolvePort) => {
    const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      try {
        const html = readFileSync(publicHtmlPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } catch {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Error al cargar la interfaz web.');
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/icon.png') {
      try {
        const iconBuf = readFileSync(resolve(__dirname, 'public', 'icon.png'));
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
        res.end(iconBuf);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/xanyclub-logo.webp') {
      try {
        const logoBuf = readFileSync(resolve(__dirname, 'public', 'xanyclub-logo.webp'));
        res.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=3600' });
        res.end(logoBuf);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: state\ndata: ${JSON.stringify(buildPublicState())}\n\n`);
      sseClients.add(res);

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 15000);

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildPublicState()));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/reset-timer') {
      customStartTime = Date.now();
      lastSentKey = '';
      void tick(true);
      broadcastState(true);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, customStartTime }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/upload-image') {
      let body = '';
      let tooLarge = false;
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 12 * 1024 * 1024) {
          tooLarge = true;
          req.destroy();
        }
      });
      req.on('end', async () => {
        if (tooLarge) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'La imagen es demasiado pesada (máx. 8 MB)' }));
          return;
        }
        try {
          const { filename, dataUrl } = JSON.parse(body);
          const match = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
          if (!match) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Formato de imagen inválido' }));
            return;
          }
          const mime = match[1];
          const buffer = Buffer.from(match[2], 'base64');
          const form = new FormData();
          form.append('reqtype', 'fileupload');
          form.append('fileToUpload', new Blob([buffer], { type: mime }), filename || 'image.png');

          const upRes = await fetch('https://catbox.moe/user/api.php', { method: 'POST', body: form });
          const text = (await upRes.text()).trim();
          if (!upRes.ok || !/^https?:\/\//i.test(text)) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'No se pudo subir la imagen al servidor público' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, url: text }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e?.message || 'Error al procesar la imagen' }));
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/toggle') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        try {
          const data = JSON.parse(body);
          config.enabled = Boolean(data.enabled);
          saveConfigToFile({ enabled: config.enabled });
          void tick(true);
          broadcastState(true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, enabled: config.enabled }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'JSON inválido' }));
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        try {
          const data = JSON.parse(body);
          for (const keyName of ['largeImageKey', 'smallImageKey']) {
            const imgVal = String(data?.custom?.[keyName] || '').trim();
            if (imgVal) {
              if (/cdn\.discordapp\.com\/attachments\//i.test(imgVal)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Discord bloquea enlaces de cdn.discordapp.com/attachments. Usa el botón 📁 Subir o un Asset Key.' }));
                return;
              }
              if (imgVal.length > 256) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'El enlace de la imagen supera el límite de 256 caracteres de Discord. Usa el botón 📁 Subir.' }));
                return;
              }
            }
          }
          const oldClientId = config.discordClientId;
          saveConfigToFile(data);

          if (data.discordClientId && data.discordClientId !== oldClientId) {
            console.log('🔄 Discord Client ID actualizado. Reconectando RPC...');
            void connectRpc();
          } else {
            lastSentKey = '';
            void tick(true);
          }

          broadcastState(true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, config }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e?.message || 'Error al guardar configuración' }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

    server.listen(listenPort, () => {
      globalThis.__xanyPort = listenPort;
      const webUrl = `http://localhost:${listenPort}`;
      console.log(`\n======================================================`);
      console.log(`🌟 XanyPresence corriendo en: ${webUrl}`);
      console.log(`🌐 Abriendo editor visual en tu navegador...`);
      console.log(`======================================================\n`);

      if (process.env.XANY_ELECTRON !== '1') {
        execFile('cmd.exe', ['/c', 'start', webUrl], () => {});
      }
      resolvePort(listenPort);
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        const nextPort = listenPort + 1;
        config.port = nextPort;
        startWebServer(nextPort).then(resolvePort);
      } else {
        console.error('Error en el servidor web:', err);
        resolvePort(listenPort);
      }
    });
  });
}

globalThis.__xanyControls = {
  isEnabled: () => config.enabled !== false,
  toggleEnabled: () => {
    config.enabled = config.enabled === false;
    saveConfigToFile({ enabled: config.enabled });
    lastSentKey = '';
    void tick(true);
    broadcastState(true);
    return config.enabled;
  },
};

// Iniciar procesos
globalThis.__xanyReady = startWebServer();
void connectRpc();
void refreshAppMetadata(config.discordClientId);
setInterval(() => void tick(), 800);
