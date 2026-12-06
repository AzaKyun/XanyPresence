import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import RPC from 'discord-rpc';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.XANY_DATA_DIR || __dirname;
if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
const configPath = resolve(dataDir, 'config.json');
const smtcSourcePath = resolve(dataDir, 'smtc-source.txt');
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
  statusDisplayType: 0,
  mediaSource: 'all',
  minUpdateIntervalMs: 2500,
  showProgressBar: true,
  pauseWhenNotPlaying: true,
  lyricPrefix: '🎤 ',
  trackPrefix: '🎵 ',
  noLyricFallback: 'Sin letra sincronizada',
  openAtLogin: false,
  buttons: [],
  presets: [],
  afk: {
    enabled: false,
    minutes: 10,
    details: '💤 Ausente (AFK)',
    state: 'Vuelvo enseguida',
  },
  previewProfile: { name: '', handle: '', avatar: '', banner: '' },
  custom: {
    details: '🎵 {cancion}',
    state: '🎤 {letra}',
    largeImageKey: '',
    largeImageText: '',
    smallImageKey: '',
    smallImageText: '',
    showTimer: true,
    timerMode: 'elapsed',
    countdownTarget: '',
    partySize: 0,
    partyMax: 0,
    buttons: [],
  },
};

let config = existsSync(configPath)
  ? {
      ...DEFAULT_CONFIG,
      ...JSON.parse(readFileSync(configPath, 'utf8')),
      afk: { ...DEFAULT_CONFIG.afk, ...(JSON.parse(readFileSync(configPath, 'utf8')).afk || {}) },
      previewProfile: { ...DEFAULT_CONFIG.previewProfile, ...(JSON.parse(readFileSync(configPath, 'utf8')).previewProfile || {}) },
      custom: { ...DEFAULT_CONFIG.custom, ...(JSON.parse(readFileSync(configPath, 'utf8')).custom || {}) },
    }
  : { ...DEFAULT_CONFIG };
if (!existsSync(configPath)) {
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}

function syncSmtcSourceFile() {
  const source = ['all', 'spotify', 'youtube', 'soundcloud', 'applemusic', 'browser'].includes(config.mediaSource)
    ? config.mediaSource
    : 'all';
  try {
    writeFileSync(smtcSourcePath, source, 'utf8');
  } catch {}
}
syncSmtcSourceFile();

function saveConfigToFile(newConfig) {
  config = {
    ...config,
    ...newConfig,
    afk: {
      ...(config.afk || DEFAULT_CONFIG.afk),
      ...(newConfig.afk || {}),
    },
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
  syncSmtcSourceFile();
}

const trackCache = new Map();
const appMetadataCache = new Map();
const sseClients = new Set();
let customStartTime = Date.now();
let latestSpotifyState = { playing: false, sampledAt: Date.now(), activeWindow: '' };
let smtcDaemon = null;

function startSmtcDaemon() {
  if (smtcDaemon) return;
  syncSmtcSourceFile();
  smtcDaemon = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', smtcScript, '-SourceFile', smtcSourcePath],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  );

  const rl = createInterface({ input: smtcDaemon.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    try {
      const parsed = JSON.parse(trimmed);
      latestSpotifyState = {
        ...latestSpotifyState,
        ...parsed,
        sampledAt: Date.now(),
      };
    } catch {}
  });

  smtcDaemon.on('exit', () => {
    smtcDaemon = null;
    setTimeout(startSmtcDaemon, 1500);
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

function getLyricWindow(lyrics, positionSec) {
  if (!lyrics || lyrics.length === 0) return { prevLyric: null, currentLyric: null, nextLyric: null };
  let idx = -1;
  for (let i = 0; i < lyrics.length; i++) {
    if (lyrics[i].timeSec <= positionSec + 0.3) {
      idx = i;
    } else {
      break;
    }
  }
  return {
    prevLyric: idx > 0 ? lyrics[idx - 1].text : null,
    currentLyric: idx >= 0 ? lyrics[idx].text : null,
    nextLyric: idx + 1 < lyrics.length ? lyrics[idx + 1].text : null,
  };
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
let tickInFlight = false;
let lastBroadcastSignature = '';
let rpcStatus = { lastOkAt: null, lastError: null, isAfk: false };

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
    rpcStatus,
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
    rpcStatus: payload.rpcStatus,
    playing: payload.spotify?.playing,
    title: payload.spotify?.title,
    artist: payload.spotify?.artist,
    lyric: payload.spotify?.currentLyric,
    nextLyric: payload.spotify?.nextLyric,
    activeWindow: payload.spotify?.activeWindow,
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

let rpcReconnectTimer = null;
let rpcConnecting = false;

function scheduleRpcReconnect(delayMs = 5000) {
  if (rpcReconnectTimer) {
    clearTimeout(rpcReconnectTimer);
  }
  rpcReconnectTimer = setTimeout(() => {
    rpcReconnectTimer = null;
    void connectRpc();
  }, delayMs);
}

async function connectRpc() {
  if (rpcConnecting) return;
  rpcConnecting = true;

  if (rpcReconnectTimer) {
    clearTimeout(rpcReconnectTimer);
    rpcReconnectTimer = null;
  }

  if (rpc) {
    const oldRpc = rpc;
    rpc = null;
    try {
      oldRpc.removeAllListeners();
      await oldRpc.destroy();
    } catch {}
  }

  rpcReady = false;
  connectedUser = null;
  broadcastState(true);

  if (!config.discordClientId || config.discordClientId === 'PEGA_AQUI_TU_CLIENT_ID') {
    console.log('⚠️ Esperando a que configures un Discord Client ID en el panel web...');
    rpcConnecting = false;
    return;
  }

  void refreshAppMetadata(config.discordClientId);

  const client = new RPC.Client({ transport: 'ipc' });
  rpc = client;

  client.on('ready', () => {
    if (rpc !== client) return;
    rpcReady = true;
    rpcStatus.lastError = null;
    connectedUser = formatDiscordUser(client.user);
    console.log('✅ Conectado a Discord Rich Presence con Client ID:', config.discordClientId);
    broadcastState(true);
    void tick(true);
  });

  client.on('disconnected', () => {
    if (rpc !== client) return;
    rpcReady = false;
    connectedUser = null;
    console.log('⚠️ Conexión con Discord perdida. Reintentando en 5s...');
    broadcastState(true);
    scheduleRpcReconnect(5000);
  });

  try {
    await client.login({ clientId: config.discordClientId });
  } catch {
    if (rpc === client) {
      console.log('⏳ Esperando a que Discord esté abierto en tu computadora...');
      scheduleRpcReconnect(5000);
    }
  } finally {
    rpcConnecting = false;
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

function getStatusDisplayType() {
  const s = Number(config.statusDisplayType);
  return [0, 1, 2].includes(s) ? s : 0;
}

async function sendRpcActivity(activity) {
  const payload = {
    type: getActivityType(),
    status_display_type: getStatusDisplayType(),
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
  if (activity.partySize > 0 && activity.partyMax >= activity.partySize) {
    payload.party = {
      id: 'xany_party',
      size: [Number(activity.partySize), Number(activity.partyMax)],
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

function resolveDynamicVars(str, spData) {
  if (!str) return '';
  const nowDate = new Date();
  const hora = nowDate.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  const fecha = nowDate.toLocaleDateString('es-ES');
  const activeWin = latestSpotifyState.activeWindow || 'Escritorio';
  const noLyricText = config.noLyricFallback ? String(config.noLyricFallback).trim() : '';

  let out = String(str)
    .replace(/\{hora\}/gi, hora)
    .replace(/\{fecha\}/gi, fecha)
    .replace(/\{ventana\}/gi, activeWin)
    .replace(/\{app\}/gi, activeWin);

  if (spData && spData.playing && spData.title) {
    const songQuery = encodeURIComponent(`${spData.title || ''} ${spData.artist || ''}`.trim());
    const songUrl = `https://open.spotify.com/search/${songQuery}`;
    out = out
      .replace(/\{letra\}/gi, spData.currentLyric || noLyricText || spData.title || '')
      .replace(/\{cancion\}/gi, spData.title || '')
      .replace(/\{artista\}/gi, spData.artist || '')
      .replace(/\{album\}/gi, spData.album || '')
      .replace(/\{url_cancion\}/gi, songUrl)
      .replace(/\{portada\}/gi, spData.coverUrl && spData.coverUrl !== 'spotify' ? spData.coverUrl : '');
  } else {
    out = out
      .replace(/\{letra\}/gi, 'Spotify en pausa')
      .replace(/\{cancion\}/gi, 'Sin reproducción')
      .replace(/\{artista\}/gi, '')
      .replace(/\{album\}/gi, '')
      .replace(/\{url_cancion\}/gi, 'https://open.spotify.com/')
      .replace(/\{portada\}/gi, '');
  }
  return out.trim();
}

function parseCountdownTarget(targetStr) {
  if (!targetStr) return null;
  const s = String(targetStr).trim();
  if (/^\d{1,2}:\d{2}$/.test(s)) {
    const [hh, mm] = s.split(':').map(Number);
    const d = new Date();
    d.setHours(hh, mm, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) && ms > Date.now() ? ms : null;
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

    // Check Auto-AFK
    const idleSec = typeof globalThis.__xanyIdleSec === 'function' ? globalThis.__xanyIdleSec() : 0;
    const afkThreshold = Math.max(1, Number(config.afk?.minutes) || 10) * 60;
    if (config.afk?.enabled && idleSec >= afkThreshold) {
      rpcStatus.isAfk = true;
      const afkActivity = {
        details: (config.afk.details || '💤 Ausente (AFK)').slice(0, 128),
        state: (config.afk.state || 'Vuelvo enseguida').slice(0, 128),
        largeImageKey: config.custom?.largeImageKey || undefined,
        startTimestamp: now - idleSec * 1000,
        instance: false,
      };
      const sendKey = `AFK|${afkActivity.details}|${afkActivity.state}`;
      if (rpcReady && rpc && (sendKey !== lastSentKey || force)) {
        try {
          await sendRpcActivity(afkActivity);
          lastSentKey = sendKey;
          lastUpdateAt = now;
          currentActivity = afkActivity;
          rpcStatus.lastOkAt = now;
          rpcStatus.lastError = null;
          broadcastState(true);
        } catch (e) {
          rpcStatus.lastError = e?.message || 'Error al enviar AFK';
        }
      } else {
        currentActivity = afkActivity;
        broadcastState();
      }
      return;
    }
    rpcStatus.isAfk = false;

    // Fetch live lyrics if Spotify/media is playing
    const spState = latestSpotifyState;
    if (spState.playing && spState.title) {
      const assets = await fetchTrackAssets(spState.artist || '', spState.title || '', spState.album || '');
      const pos = spState.positionSec + Math.max(0, (now - (spState.sampledAt || now)) / 1000);
      const { prevLyric, currentLyric, nextLyric } = getLyricWindow(assets.lyrics, pos);
      latestSpotifyState.coverUrl = assets.coverUrl;
      latestSpotifyState.prevLyric = prevLyric;
      latestSpotifyState.currentLyric = currentLyric;
      latestSpotifyState.nextLyric = nextLyric;
    } else {
      latestSpotifyState.prevLyric = null;
      latestSpotifyState.currentLyric = null;
      latestSpotifyState.nextLyric = null;
    }

    // MODO CUSTOM
    if (config.mode === 'custom') {
      const custom = config.custom || {};
      const rotSec = Math.max(15, Number(custom.imageRotationSec) || 30);
      const pickImg = (raw) => {
        const parts = String(raw || '').split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
        if (!parts.length) return '';
        if (parts.length === 1) return parts[0];
        const idx = Math.floor(Date.now() / (rotSec * 1000)) % parts.length;
        return parts[idx];
      };
      const pickText = (raw) => {
        const parts = String(raw || '').split('|').map((s) => s.trim()).filter(Boolean);
        if (!parts.length) return '';
        if (parts.length === 1) return parts[0];
        const idx = Math.floor(Date.now() / (rotSec * 1000)) % parts.length;
        return parts[idx];
      };
      const resolvedDetails = resolveDynamicVars(pickText(custom.details), latestSpotifyState);
      const resolvedState = resolveDynamicVars(pickText(custom.state), latestSpotifyState);
      const resolvedLargeImg = resolveDynamicVars(pickImg(custom.largeImageKey), latestSpotifyState) || undefined;
      const resolvedSmallImg = resolveDynamicVars(pickImg(custom.smallImageKey), latestSpotifyState) || undefined;
      const resolvedLargeText = resolveDynamicVars(custom.largeImageText || '', latestSpotifyState);
      const resolvedSmallText = resolveDynamicVars(custom.smallImageText || '', latestSpotifyState);

      const activity = {
        details: resolvedDetails ? resolvedDetails.slice(0, 128) : undefined,
        state: resolvedState ? resolvedState.slice(0, 128) : undefined,
        largeImageKey: resolvedLargeImg,
        largeImageText: resolvedLargeText ? resolvedLargeText.slice(0, 128) : undefined,
        smallImageKey: resolvedSmallImg,
        smallImageText: resolvedSmallText ? resolvedSmallText.slice(0, 128) : undefined,
        partySize: Number(custom.partySize) || 0,
        partyMax: Number(custom.partyMax) || 0,
        instance: false,
      };

      const tMode = custom.timerMode || (custom.showTimer === false ? 'none' : 'elapsed');
      if (tMode === 'elapsed') {
        activity.startTimestamp = customStartTime;
      } else if (tMode === 'countdown') {
        const endMs = parseCountdownTarget(custom.countdownTarget);
        if (endMs) activity.endTimestamp = endMs;
      }

      const btns = sanitizeButtons(custom.buttons);
      if (btns) activity.buttons = btns;

      if (!rpcReady || !rpc) {
        currentActivity = activity;
        broadcastState();
        return;
      }

      const sendKey = JSON.stringify({ ...activity, type: getActivityType(), sdt: getStatusDisplayType() });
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
        rpcStatus.lastOkAt = now;
        rpcStatus.lastError = null;
        broadcastState(true);
      } catch (e) {
        rpcStatus.lastError = e?.message || 'Error al enviar actividad';
        broadcastState();
      }
      return;
    }

    // MODO SPOTIFY
    if (!spState.playing || !spState.title) {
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

    const detailsText = spState.currentLyric
      ? `${config.lyricPrefix ?? '🎤 '}${spState.currentLyric}`.slice(0, 128)
      : `${config.trackPrefix ?? '🎵 '}${spState.title}`.slice(0, 128);
    const stateText = `${spState.title} — ${spState.artist}`.slice(0, 128);

    const activity = {
      details: detailsText,
      state: stateText,
      largeImageKey: spState.coverUrl || 'spotify',
      largeImageText: (spState.album || spState.title || 'Spotify').slice(0, 128),
      instance: false,
    };

    if (config.showProgressBar && spState.durationSec > 0) {
      const startMs = (spState.sampledAt || now) - Math.round((spState.positionSec || 0) * 1000);
      const endMs = startMs + Math.round(spState.durationSec * 1000);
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

    const sendKey = `${getActivityType()}|${getStatusDisplayType()}|${detailsText}|${stateText}|${config.showProgressBar}|${JSON.stringify(btns || [])}`;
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
      rpcStatus.lastOkAt = now;
      rpcStatus.lastError = null;
      broadcastState(true);
    } catch (e) {
      rpcStatus.lastError = e?.message || 'Error al enviar actividad';
      broadcastState();
    }
  } finally {
    tickInFlight = false;
  }
}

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
          if (body.length > 16 * 1024 * 1024) {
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
            const mime = match[1].toLowerCase();
            const buffer = Buffer.from(match[2], 'base64');
            const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
            const ext = extMap[mime] || 'png';
            const cleanBase = String(filename || 'image').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'image';
            const safeName = `${cleanBase}.${ext}`;

            const uploaders = [
              {
                name: 'pixhost.to',
                run: async () => {
                  const form = new FormData();
                  form.append('content_type', '0');
                  form.append('img', new Blob([buffer], { type: mime }), safeName);
                  const r = await fetch('https://api.pixhost.to/images', {
                    method: 'POST',
                    headers: { 'User-Agent': 'XanyPresence/1.0' },
                    body: form,
                    signal: AbortSignal.timeout(12000),
                  });
                  const json = await r.json().catch(() => null);
                  const th = json?.th_url;
                  if (!r.ok || !th) throw new Error(json?.error_msg || `HTTP ${r.status}`);
                  return String(th).replace(/^https:\/\/t(\d+)\.pixhost\.to\/thumbs\//, 'https://img$1.pixhost.to/images/');
                },
              },
              {
                name: 'put.icu',
                run: async () => {
                  const r = await fetch('https://put.icu/upload/', {
                    method: 'PUT',
                    headers: { Accept: 'application/json', 'User-Agent': 'XanyPresence/1.0' },
                    body: buffer,
                    signal: AbortSignal.timeout(12000),
                  });
                  const json = await r.json().catch(() => null);
                  if (!r.ok || !json?.direct_url) throw new Error(`HTTP ${r.status}`);
                  return String(json.direct_url);
                },
              },
              {
                name: 'litterbox',
                run: async () => {
                  const form = new FormData();
                  form.append('reqtype', 'fileupload');
                  form.append('time', '72h');
                  form.append('fileToUpload', new Blob([buffer], { type: mime }), safeName);
                  const r = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
                    method: 'POST',
                    headers: { 'User-Agent': 'XanyPresence/1.0' },
                    body: form,
                    signal: AbortSignal.timeout(12000),
                  });
                  const text = (await r.text()).trim();
                  if (!r.ok || !/^https?:\/\//i.test(text)) throw new Error(`HTTP ${r.status}`);
                  return text;
                },
              },
              {
                name: 'tmpfiles.org',
                run: async () => {
                  const form = new FormData();
                  form.append('file', new Blob([buffer], { type: mime }), safeName);
                  const r = await fetch('https://tmpfiles.org/api/v1/upload', {
                    method: 'POST',
                    headers: { 'User-Agent': 'XanyPresence/1.0' },
                    body: form,
                    signal: AbortSignal.timeout(12000),
                  });
                  const json = await r.json().catch(() => null);
                  const rawUrl = json?.data?.url;
                  if (!r.ok || !rawUrl) throw new Error(`HTTP ${r.status}`);
                  return String(rawUrl).replace('https://tmpfiles.org/', 'https://tmpfiles.org/dl/');
                },
              },
            ];

            let uploadedUrl = '';
            let usedHost = '';
            const errors = [];
            for (const up of uploaders) {
              try {
                const candidate = await up.run();
                if (/^https?:\/\//i.test(candidate)) {
                  uploadedUrl = candidate;
                  usedHost = up.name;
                  break;
                }
              } catch (err) {
                errors.push(`${up.name}: ${err?.message || 'error'}`);
              }
            }

            if (!uploadedUrl) {
              console.warn('[Upload] Fallaron todos los servidores:', errors.join(' | '));
              res.writeHead(502, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `No se pudo subir la imagen (${errors.join(', ')})` }));
              return;
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, url: uploadedUrl, host: usedHost }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e?.message || 'Error al procesar la imagen' }));
          }
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/updater/status') {
        const updater = globalThis.__xanyUpdater;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(updater ? updater.getState() : { supported: false, status: 'unavailable' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/updater/check') {
        const updater = globalThis.__xanyUpdater;
        const result = updater ? await updater.check() : { supported: false, status: 'unavailable' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/updater/download') {
        const updater = globalThis.__xanyUpdater;
        const result = updater ? await updater.download() : { supported: false, status: 'unavailable' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/updater/install') {
        const updater = globalThis.__xanyUpdater;
        const ok = updater ? updater.install() : false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/diagnostics') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          discordConnected: Boolean(rpcReady && rpc),
          hasClientId: Boolean(config.discordClientId && String(config.discordClientId).trim().length >= 17),
          mode: config.mode,
          enabled: Boolean(config.enabled),
          isAfk: Boolean(rpcStatus.isAfk),
          lastError: rpcStatus.lastError || null,
          lastOkAt: rpcStatus.lastOkAt || null,
          activeWindow: latestSpotifyState.activeWindow || null,
        }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/discord/reconnect') {
        try {
          if (rpc) {
            try { await rpc.destroy(); } catch {}
            rpc = null;
          }
          rpcReady = false;
          rpcConnecting = false;
          lastSentKey = null;
          connectDiscord();
          setTimeout(() => { void tick(true); }, 1200);
          broadcastState(true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e?.message || 'Error al reconectar' }));
        }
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

      if (req.method === 'POST' && url.pathname.startsWith('/api/presets/')) {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          try {
            const data = JSON.parse(body || '{}');
            const action = url.pathname.split('/').pop();
            const list = Array.isArray(config.presets) ? [...config.presets] : [];

            if (action === 'save') {
              const name = String(data.name || '').trim().slice(0, 32);
              if (!name) throw new Error('Escribe un nombre para el perfil');
              const preset = {
                id: data.id || String(Date.now()),
                name,
                mode: config.mode,
                activityType: config.activityType,
                statusDisplayType: config.statusDisplayType,
                mediaSource: config.mediaSource,
                custom: { ...(config.custom || {}) },
              };
              const idx = list.findIndex((p) => p.id === preset.id || p.name.toLowerCase() === name.toLowerCase());
              if (idx >= 0) list[idx] = preset;
              else list.push(preset);
              saveConfigToFile({ presets: list });
            } else if (action === 'apply') {
              const found = list.find((p) => p.id === data.id);
              if (!found) throw new Error('Perfil no encontrado');
              saveConfigToFile({
                mode: found.mode || 'custom',
                activityType: found.activityType ?? 0,
                statusDisplayType: found.statusDisplayType ?? 0,
                mediaSource: found.mediaSource || 'all',
                custom: { ...(found.custom || {}) },
              });
              lastSentKey = '';
              void tick(true);
            } else if (action === 'delete') {
              saveConfigToFile({ presets: list.filter((p) => p.id !== data.id) });
            }

            broadcastState(true);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, config }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e?.message || 'Error en perfiles' }));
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
              if (imgVal && !/\{portada\}/i.test(imgVal)) {
                if (/cdn\.discordapp\.com\/attachments\//i.test(imgVal)) {
                  res.writeHead(400, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: 'Discord bloquea enlaces de cdn.discordapp.com/attachments. Usa 📁 Subir o un Asset Key.' }));
                  return;
                }
                if (imgVal.length > 256) {
                  res.writeHead(400, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: 'El enlace de la imagen supera 256 caracteres. Usa 📁 Subir.' }));
                  return;
                }
              }
            }
            const oldClientId = config.discordClientId;
            saveConfigToFile(data);

            if (typeof data.openAtLogin === 'boolean') {
              globalThis.__xanyControls?.setOpenAtLogin?.(data.openAtLogin);
            }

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
      console.log(`🌟 XanyPresence corriendo en: ${webUrl}`);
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
  getPresets: () => config.presets || [],
  applyPreset: (id) => {
    const found = (config.presets || []).find((p) => p.id === id);
    if (!found) return;
    saveConfigToFile({
      mode: found.mode || 'custom',
      activityType: found.activityType ?? 0,
      statusDisplayType: found.statusDisplayType ?? 0,
      mediaSource: found.mediaSource || 'all',
      custom: { ...(found.custom || {}) },
    });
    lastSentKey = '';
    void tick(true);
    broadcastState(true);
  },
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
startSmtcDaemon();
globalThis.__xanyReady = startWebServer();
void connectRpc();
void refreshAppMetadata(config.discordClientId);
setInterval(() => void tick(), 650);
