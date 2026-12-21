import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import RPC from 'discord-rpc';

const resolvedFfmpegPath = ffmpegPath ? String(ffmpegPath).replace('app.asar', 'app.asar.unpacked') : null;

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
  closeBehavior: 'minimize',
  alwaysOnTop: false,
  pauseGraceSec: 0,
  preferredDiscordTheme: 'ash',
  buttons: [],
  activePresetId: '',
  presets: [],
  afk: {
    enabled: false,
    minutes: 10,
    discordClientId: '',
    activityType: 0,
    statusDisplayType: 0,
    details: '💤 Ausente (AFK)',
    state: 'Vuelvo enseguida',
    largeImageKey: '',
    largeImageText: '',
    smallImageKey: '',
    smallImageText: '',
    timerMode: 'elapsed',
    countdownTarget: '',
    partySize: 0,
    partyMax: 0,
    buttons: [],
  },
  previewProfile: {
    name: '',
    handle: '',
    avatar: '',
    banner: '',
    themePrimary: '',
    themeAccent: '',
    badges: ['hypesquad_balance', 'nitro', 'active_dev'],
    pronouns: '',
    customStatus: '',
    status: 'online',
  },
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
let latestSpotifyState = { playing: false, sampledAt: Date.now(), activeWindow: '', activeGame: '' };
let smtcDaemon = null;
let smtcRestartTimer = null;
let activeHttpServer = null;
let tickTimer = null;
let isShuttingDown = false;

function startSmtcDaemon() {
  if (smtcDaemon || isShuttingDown) return;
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
    if (!isShuttingDown) {
      smtcRestartTimer = setTimeout(() => {
        smtcRestartTimer = null;
        startSmtcDaemon();
      }, 1500);
    }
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
  // Keep only the current playing track in RAM to avoid memory growth
  trackCache.clear();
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
let presetAppMeta = null;
let afkAppMeta = null;
let activeRpcClientId = '';
let lastSentKey = '';
let lastUpdateAt = 0;
let currentActivity = null;
let tickInFlight = false;
let lastBroadcastSignature = '';
let spotifyPausedAt = 0;
let rpcStatus = { lastOkAt: null, lastError: null, isAfk: false };

function buildPublicState() {
  return {
    serverTime: Date.now(),
    config,
    discord: {
      connected: rpcReady,
      clientId: config.discordClientId,
      activeClientId: activeRpcClientId || config.discordClientId,
      user: connectedUser,
      app: currentAppMeta,
      presetApp: presetAppMeta,
      afkApp: afkAppMeta,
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
  const activePreset = (config.presets || []).find((p) => p.id === config.activePresetId);
  const presetId = String(activePreset?.discordClientId || '').trim();
  presetAppMeta = presetId.length >= 17 ? await fetchAppMetadata(presetId) : null;
  const afkId = String(config.afk?.discordClientId || '').trim();
  afkAppMeta = afkId.length >= 17 ? await fetchAppMetadata(afkId) : null;
  broadcastState(true);
}

function getDesiredClientId(isAfkNow = rpcStatus.isAfk) {
  const afkId = String(config.afk?.discordClientId || '').trim();
  if (isAfkNow && afkId.length >= 17 && afkId !== 'PEGA_AQUI_TU_CLIENT_ID') {
    return afkId;
  }
  const activePreset = (config.presets || []).find((p) => p.id === config.activePresetId);
  const presetId = String(activePreset?.discordClientId || '').trim();
  if (presetId.length >= 17 && presetId !== 'PEGA_AQUI_TU_CLIENT_ID') {
    return presetId;
  }
  return String(config.discordClientId || '').trim();
}

let rpcReconnectTimer = null;
let rpcConnecting = false;

function scheduleRpcReconnect(delayMs = 5000) {
  if (isShuttingDown) return;
  if (rpcReconnectTimer) {
    clearTimeout(rpcReconnectTimer);
  }
  rpcReconnectTimer = setTimeout(() => {
    rpcReconnectTimer = null;
    void connectRpc();
  }, delayMs);
}

async function connectRpc(targetClientId = null) {
  if (rpcConnecting || isShuttingDown) return;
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
      await Promise.race([
        oldRpc.destroy().catch(() => {}),
        new Promise((r) => setTimeout(r, 1200)),
      ]);
    } catch {}
  }

  rpcReady = false;
  connectedUser = null;
  const desiredClientId = (targetClientId || getDesiredClientId() || '').trim();
  activeRpcClientId = desiredClientId;
  broadcastState(true);

  if (!desiredClientId || desiredClientId === 'PEGA_AQUI_TU_CLIENT_ID') {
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
    console.log('✅ Conectado a Discord Rich Presence con Client ID:', desiredClientId);
    broadcastState(true);
    void tick(true);
  });

  client.on('disconnected', () => {
    if (rpc !== client) return;
    rpcReady = false;
    connectedUser = null;
    console.log('⚠️ Conexión con Discord perdida. Reintentando en 4s...');
    broadcastState(true);
    scheduleRpcReconnect(4000);
  });

  try {
    await Promise.race([
      client.login({ clientId: desiredClientId }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('IPC login timeout')), 8000)),
    ]);
  } catch {
    if (rpc === client) {
      try {
        client.removeAllListeners();
        await Promise.race([client.destroy().catch(() => {}), new Promise((r) => setTimeout(r, 600))]);
      } catch {}
      if (rpc === client) rpc = null;
      console.log('⏳ Esperando a que Discord esté abierto en tu computadora...');
      scheduleRpcReconnect(4000);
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

const VALID_ACTIVITY_TYPES = new Set([0, 1, 2, 3, 5]);
function getActivityType() {
  const t = Number(config.activityType);
  if (t === -1) {
    if (latestSpotifyState.activeGame) return 0;
    if (latestSpotifyState.playing && latestSpotifyState.title) return 2;
    return 0;
  }
  return VALID_ACTIVITY_TYPES.has(t) ? t : 0;
}

function getStatusDisplayType() {
  const s = Number(config.statusDisplayType);
  return [0, 1, 2].includes(s) ? s : 0;
}

async function sendRpcActivity(activity) {
  const actType = activity.activityType !== undefined ? Number(activity.activityType) : getActivityType();
  const dispType = activity.statusDisplayType !== undefined ? Number(activity.statusDisplayType) : getStatusDisplayType();
  const payload = {
    type: [0, 1, 2, 3, 5].includes(actType) ? actType : 0,
    status_display_type: [0, 1, 2].includes(dispType) ? dispType : 0,
    details: activity.details,
    state: activity.state,
    instance: !!activity.instance,
  };
  if (activity.startTimestamp || activity.endTimestamp) {
    const timestamps = {};
    if (Number.isFinite(Number(activity.startTimestamp)) && Number(activity.startTimestamp) > 0) {
      timestamps.start = Math.floor(Number(activity.startTimestamp));
    }
    if (Number.isFinite(Number(activity.endTimestamp)) && Number(activity.endTimestamp) > 0) {
      timestamps.end = Math.floor(Number(activity.endTimestamp));
    }
    if (timestamps.start || timestamps.end) {
      payload.timestamps = timestamps;
    }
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
  const rawPartySize = Number(activity.partySize) || 0;
  if (rawPartySize > 0) {
    const pSize = Math.max(1, Math.min(99, Math.floor(rawPartySize)));
    const rawPartyMax = Number(activity.partyMax) || 0;
    const pMax = Math.max(pSize, Math.min(99, Math.floor(rawPartyMax > 0 ? rawPartyMax : pSize)));
    if (!payload.state) {
      payload.state = 'En grupo';
    }
    payload.party = {
      id: 'xany_party',
      size: [pSize, pMax],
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
  const activeGame = latestSpotifyState.activeGame || 'Ningún juego';
  const noLyricText = config.noLyricFallback ? String(config.noLyricFallback).trim() : '';
  const hasGame = Boolean(latestSpotifyState.activeGame);
  const hasMusic = Boolean(spData && spData.playing && spData.title);
  const autoText = hasGame
    ? latestSpotifyState.activeGame
    : (hasMusic ? spData.title : (noLyricText || activeWin || 'En el escritorio'));
  const autoEmojiText = hasGame
    ? `🎮 ${latestSpotifyState.activeGame}`
    : (hasMusic ? `🎵 ${spData.title}` : `💻 ${noLyricText || activeWin || 'En el escritorio'}`);

  let out = String(str)
    .replace(/\{hora\}/gi, hora)
    .replace(/\{fecha\}/gi, fecha)
    .replace(/\{ventana\}/gi, activeWin)
    .replace(/\{juego\}/gi, activeGame)
    .replace(/\{auto_emoji\}/gi, autoEmojiText)
    .replace(/\{auto\}/gi, autoText)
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

const countdownAnchors = new Map();

function parseCountdownTarget(targetStr, scope = 'custom') {
  if (!targetStr) {
    countdownAnchors.delete(scope);
    return null;
  }
  const s = String(targetStr).trim();
  if (!s) {
    countdownAnchors.delete(scope);
    return null;
  }
  if (/^\d{1,2}:\d{2}$/.test(s)) {
    const [hh, mm] = s.split(':').map(Number);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      const d = new Date();
      d.setHours(hh, mm, 0, 0);
      if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
      return d.getTime();
    }
  }
  const relMatch = s.match(/^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/i);
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const h = Number(relMatch[1] || 0);
    const m = Number(relMatch[2] || 0);
    const sec = Number(relMatch[3] || 0);
    const durationMs = (h * 3600 + m * 60 + sec) * 1000;
    if (durationMs > 0) {
      const prev = countdownAnchors.get(scope);
      if (!prev || prev.raw !== s) {
        const endMs = Date.now() + durationMs;
        countdownAnchors.set(scope, { raw: s, endMs });
        return endMs;
      }
      return prev.endMs > Date.now() ? prev.endMs : null;
    }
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
    const isAfkNow = Boolean(config.afk?.enabled && idleSec >= afkThreshold);
    const desiredClientId = getDesiredClientId(isAfkNow);
    if (desiredClientId && desiredClientId !== activeRpcClientId && !rpcConnecting) {
      rpcStatus.isAfk = isAfkNow;
      lastSentKey = '';
      await connectRpc(desiredClientId);
      return;
    }

    if (isAfkNow) {
      rpcStatus.isAfk = true;
      const afk = config.afk || {};
      const afkDetails = resolveDynamicVars(afk.details || '💤 Ausente (AFK)', latestSpotifyState);
      const afkState = resolveDynamicVars(afk.state || 'Vuelvo enseguida', latestSpotifyState);
      const afkLargeImg = resolveDynamicVars(afk.largeImageKey || '', latestSpotifyState) || undefined;
      const afkSmallImg = resolveDynamicVars(afk.smallImageKey || '', latestSpotifyState) || undefined;
      const afkLargeText = resolveDynamicVars(afk.largeImageText || '', latestSpotifyState);
      const afkSmallText = resolveDynamicVars(afk.smallImageText || '', latestSpotifyState);
      const afkActivity = {
        activityType: afk.activityType !== undefined ? Number(afk.activityType) : 0,
        statusDisplayType: afk.statusDisplayType !== undefined ? Number(afk.statusDisplayType) : 0,
        details: afkDetails ? afkDetails.slice(0, 128) : undefined,
        state: afkState ? afkState.slice(0, 128) : undefined,
        largeImageKey: afkLargeImg,
        largeImageText: afkLargeText ? afkLargeText.slice(0, 128) : undefined,
        smallImageKey: afkSmallImg,
        smallImageText: afkSmallText ? afkSmallText.slice(0, 128) : undefined,
        partySize: Number(afk.partySize) || 0,
        partyMax: Number(afk.partyMax) || 0,
        instance: false,
      };
      const afkTimerMode = afk.timerMode || 'elapsed';
      if (afkTimerMode === 'elapsed') {
        afkActivity.startTimestamp = now - idleSec * 1000;
      } else if (afkTimerMode === 'countdown') {
        const endMs = parseCountdownTarget(afk.countdownTarget, 'afk');
        if (endMs) afkActivity.endTimestamp = endMs;
      }
      const afkBtns = sanitizeButtons(afk.buttons);
      if (afkBtns) afkActivity.buttons = afkBtns;

      const sendKey = JSON.stringify({
        ...afkActivity,
        startTimestamp: afkTimerMode === 'elapsed' ? 'ELAPSED' : afkActivity.startTimestamp,
        mode: 'AFK',
      });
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
        const endMs = parseCountdownTarget(custom.countdownTarget, 'custom');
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
        if (!spotifyPausedAt) spotifyPausedAt = now;
        const graceMs = Math.max(0, Number(config.pauseGraceSec) || 0) * 1000;
        if (now - spotifyPausedAt >= graceMs) {
          currentActivity = null;
          if (rpcReady && rpc && lastSentKey !== 'CLEARED') {
            await rpc.clearActivity().catch(() => {});
            lastSentKey = 'CLEARED';
          }
        }
      }
      broadcastState();
      return;
    }
    spotifyPausedAt = 0;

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

async function uploadImageBuffer(buffer, mime, safeName, ext) {
  const uploaders = [
    {
      name: 'catbox.moe',
      run: async () => {
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('fileToUpload', new Blob([buffer], { type: mime }), safeName);
        const r = await fetch('https://catbox.moe/user/api.php', {
          method: 'POST',
          headers: { 'User-Agent': 'XanyPresence/1.0' },
          body: form,
          signal: AbortSignal.timeout(20000),
        });
        const text = (await r.text()).trim();
        if (!r.ok || !/^https?:\/\//i.test(text)) throw new Error(`HTTP ${r.status}`);
        return text;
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
          signal: AbortSignal.timeout(15000),
        });
        const text = (await r.text()).trim();
        if (!r.ok || !/^https?:\/\//i.test(text)) throw new Error(`HTTP ${r.status}`);
        return text;
      },
    },
    {
      name: 'put.icu',
      run: async () => {
        const r = await fetch('https://put.icu/upload/', {
          method: 'PUT',
          headers: { Accept: 'application/json', 'User-Agent': 'XanyPresence/1.0' },
          body: buffer,
          signal: AbortSignal.timeout(15000),
        });
        const json = await r.json().catch(() => null);
        if (!r.ok || !json?.direct_url) throw new Error(`HTTP ${r.status}`);
        return String(json.direct_url);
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
          signal: AbortSignal.timeout(15000),
        });
        const json = await r.json().catch(() => null);
        const rawUrl = json?.data?.url;
        if (!r.ok || !rawUrl) throw new Error(`HTTP ${r.status}`);
        return String(rawUrl).replace('https://tmpfiles.org/', 'https://tmpfiles.org/dl/');
      },
    },
    ...(ext !== 'gif' ? [{
      name: 'pixhost.to',
      run: async () => {
        const form = new FormData();
        form.append('content_type', '0');
        form.append('img', new Blob([buffer], { type: mime }), safeName);
        const r = await fetch('https://api.pixhost.to/images', {
          method: 'POST',
          headers: { 'User-Agent': 'XanyPresence/1.0' },
          body: form,
          signal: AbortSignal.timeout(15000),
        });
        const json = await r.json().catch(() => null);
        const th = json?.th_url;
        if (!r.ok || !th) throw new Error(json?.error_msg || `HTTP ${r.status}`);
        return String(th).replace(/^https:\/\/t(\d+)\.pixhost\.to\/thumbs\//, 'https://img$1.pixhost.to/images/');
      },
    }] : []),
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
    throw new Error(`No se pudo subir la imagen (${errors.join(', ')})`);
  }
  return { url: uploadedUrl, host: usedHost };
}

function runFfmpegAsync(args) {
  return new Promise((resolveRun, rejectRun) => {
    if (!resolvedFfmpegPath || !existsSync(resolvedFfmpegPath)) {
      rejectRun(new Error('ffmpeg no está disponible en este entorno'));
      return;
    }
    execFile(resolvedFfmpegPath, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err) => {
      if (err) rejectRun(err);
      else resolveRun();
    });
  });
}

async function convertVideoToOptimizedGif(inputBuffer, extHint = 'mp4') {
  const MAX_GIF_BYTES = Math.floor(7.9 * 1024 * 1024);
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inPath = resolve(tmpdir(), `xany_in_${stamp}.${extHint}`);
  const outPath = resolve(tmpdir(), `xany_out_${stamp}.gif`);

  const passes = [
    { size: 256, fps: 30, colors: 256, bayer: 2 },
    { size: 224, fps: 30, colors: 256, bayer: 3 },
    { size: 200, fps: 24, colors: 256, bayer: 3 },
    { size: 180, fps: 20, colors: 192, bayer: 3 },
    { size: 160, fps: 15, colors: 128, bayer: 4 },
    { size: 128, fps: 12, colors: 96, bayer: 4 },
    { size: 128, fps: 10, colors: 64, bayer: 5, maxSec: 8 },
  ];

  try {
    writeFileSync(inPath, inputBuffer);
    let lastSize = 0;

    for (const p of passes) {
      const scaleFilter = `scale='if(gt(iw,ih),${p.size},-2)':'if(gt(iw,ih),-2,${p.size})':flags=lanczos`;
      const vf = `fps=${p.fps},${scaleFilter},split[s0][s1];[s0]palettegen=max_colors=${p.colors}:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=${p.bayer}:diff_mode=rectangle`;
      const args = ['-y', '-i', inPath];
      if (p.maxSec) args.push('-t', String(p.maxSec));
      args.push('-vf', vf, '-loop', '0', outPath);

      await runFfmpegAsync(args);
      const st = statSync(outPath);
      lastSize = st.size;
      if (st.size <= MAX_GIF_BYTES) {
        return {
          buffer: readFileSync(outPath),
          sizeBytes: st.size,
          sizePx: p.size,
          fps: p.fps,
          colors: p.colors,
        };
      }
    }
    throw new Error(`El video es demasiado largo para ajustarse a 8 MB (${(lastSize / (1024 * 1024)).toFixed(1)} MB)`);
  } finally {
    try { unlinkSync(inPath); } catch {}
    try { unlinkSync(outPath); } catch {}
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

            const { url: uploadedUrl, host: usedHost } = await uploadImageBuffer(buffer, mime, safeName, ext);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, url: uploadedUrl, host: usedHost }));
          } catch (e) {
            const msg = e?.message || 'Error al procesar la imagen';
            res.writeHead(msg.startsWith('No se pudo subir') ? 502 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: msg }));
          }
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/upload-video') {
        const chunks = [];
        let totalLen = 0;
        let tooLarge = false;
        req.on('data', (chunk) => {
          totalLen += chunk.length;
          if (totalLen > 80 * 1024 * 1024) {
            tooLarge = true;
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', async () => {
          if (tooLarge) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'El video supera el máximo de entrada de 80 MB' }));
            return;
          }
          try {
            const rawFilename = String(req.headers['x-filename'] || 'video.mp4');
            const extMatch = rawFilename.toLowerCase().match(/\.(mp4|webm|mov|mkv)$/);
            const extHint = extMatch ? extMatch[1] : 'mp4';
            const cleanBase = rawFilename.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'video';
            const inputBuffer = Buffer.concat(chunks);
            if (!inputBuffer.length) throw new Error('Archivo de video vacío');

            const converted = await convertVideoToOptimizedGif(inputBuffer, extHint);
            const { url: uploadedUrl, host: usedHost } = await uploadImageBuffer(converted.buffer, 'image/gif', `${cleanBase}.gif`, 'gif');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              success: true,
              url: uploadedUrl,
              host: usedHost,
              sizeBytes: converted.sizeBytes,
              sizePx: converted.sizePx,
              fps: converted.fps,
            }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e?.message || 'Error al convertir video a GIF' }));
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

      if (req.method === 'POST' && url.pathname === '/api/preview/save') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const data = JSON.parse(body || '{}');
            saveConfigToFile({ previewProfile: data });
            broadcastState(true);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, config }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e?.message || 'Error al guardar previsualización' }));
          }
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/system/autostart') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const data = JSON.parse(body || '{}');
            const enabled = Boolean(data.openAtLogin);
            saveConfigToFile({ openAtLogin: enabled });
            globalThis.__xanyControls?.setOpenAtLogin?.(enabled);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, openAtLogin: enabled }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e?.message || 'Error al configurar inicio automático' }));
          }
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/system/window-prefs') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const data = JSON.parse(body || '{}');
            const patch = {};
            if (data.closeBehavior === 'minimize' || data.closeBehavior === 'quit') {
              patch.closeBehavior = data.closeBehavior;
            }
            if (typeof data.alwaysOnTop === 'boolean') {
              patch.alwaysOnTop = data.alwaysOnTop;
              globalThis.__xanyControls?.setAlwaysOnTop?.(data.alwaysOnTop);
            }
            if (data.preferredDiscordTheme === 'ash' || data.preferredDiscordTheme === 'onyx') {
              patch.preferredDiscordTheme = data.preferredDiscordTheme;
            }
            saveConfigToFile(patch);
            broadcastState(true);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, config }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e?.message || 'Error al guardar preferencias' }));
          }
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/system/open-data-dir') {
        const ok = Boolean(globalThis.__xanyControls?.openDataDir?.());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: ok }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/cache/clear') {
        trackCache.clear();
        appMetadataCache.clear();
        void refreshAppMetadata(config.discordClientId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/config/reset') {
        config = {
          ...DEFAULT_CONFIG,
          afk: { ...DEFAULT_CONFIG.afk },
          previewProfile: { ...DEFAULT_CONFIG.previewProfile },
          custom: { ...DEFAULT_CONFIG.custom },
          presets: [],
        };
        writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        syncSmtcSourceFile();
        globalThis.__xanyControls?.setOpenAtLogin?.(false);
        globalThis.__xanyControls?.setAlwaysOnTop?.(false);
        lastSentKey = '';
        void connectRpc('');
        broadcastState(true);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, config }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/config/restore') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const raw = JSON.parse(body || '{}');
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
              throw new Error('Archivo de respaldo inválido');
            }
            config = {
              ...DEFAULT_CONFIG,
              ...raw,
              afk: { ...DEFAULT_CONFIG.afk, ...(raw.afk || {}) },
              previewProfile: { ...DEFAULT_CONFIG.previewProfile, ...(raw.previewProfile || {}) },
              custom: { ...DEFAULT_CONFIG.custom, ...(raw.custom || {}) },
              presets: Array.isArray(raw.presets) ? raw.presets : [],
            };
            writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
            syncSmtcSourceFile();
            globalThis.__xanyControls?.setOpenAtLogin?.(Boolean(config.openAtLogin));
            globalThis.__xanyControls?.setAlwaysOnTop?.(Boolean(config.alwaysOnTop));
            lastSentKey = '';
            void connectRpc(getDesiredClientId());
            broadcastState(true);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, config }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e?.message || 'Error al restaurar respaldo' }));
          }
        });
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
          if (rpcReconnectTimer) {
            clearTimeout(rpcReconnectTimer);
            rpcReconnectTimer = null;
          }
          rpcReady = false;
          rpcConnecting = false;
          lastSentKey = '';
          await connectRpc(getDesiredClientId());
          setTimeout(() => { void tick(true); }, 1000);
          broadcastState(true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, connected: rpcReady }));
        } catch (e) {
          rpcConnecting = false;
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
                discordClientId: String(data.discordClientId || '').trim(),
                mode: config.mode,
                activityType: config.activityType,
                statusDisplayType: config.statusDisplayType,
                mediaSource: config.mediaSource,
                lyricPrefix: config.lyricPrefix,
                trackPrefix: config.trackPrefix,
                noLyricFallback: config.noLyricFallback,
                showProgressBar: config.showProgressBar,
                pauseWhenNotPlaying: config.pauseWhenNotPlaying,
                buttons: [...(config.buttons || [])],
                custom: { ...(config.custom || {}) },
              };
              const idx = list.findIndex((p) => p.id === preset.id || p.name.toLowerCase() === name.toLowerCase());
              if (idx >= 0) {
                preset.id = list[idx].id;
                if (data.discordClientId === undefined && list[idx].discordClientId) {
                  preset.discordClientId = list[idx].discordClientId;
                }
                list[idx] = preset;
              } else {
                list.push(preset);
              }
              saveConfigToFile({ presets: list, activePresetId: preset.id });
              const desiredId = getDesiredClientId();
              if (desiredId && desiredId !== activeRpcClientId) {
                lastSentKey = '';
                void connectRpc(desiredId);
              } else {
                void refreshAppMetadata(config.discordClientId);
              }
            } else if (action === 'rename') {
              const name = String(data.name || '').trim().slice(0, 32);
              if (!name) throw new Error('Escribe un nombre para el perfil');
              const idx = list.findIndex((p) => p.id === data.id);
              if (idx < 0) throw new Error('Perfil no encontrado');
              list[idx] = { ...list[idx], name };
              saveConfigToFile({ presets: list });
            } else if (action === 'apply') {
              const found = list.find((p) => p.id === data.id);
              if (!found) throw new Error('Perfil no encontrado');
              saveConfigToFile({
                activePresetId: found.id,
                discordClientId: found.discordClientId || config.discordClientId,
                mode: found.mode || 'custom',
                activityType: found.activityType ?? 0,
                statusDisplayType: found.statusDisplayType ?? 0,
                mediaSource: found.mediaSource || 'all',
                lyricPrefix: found.lyricPrefix ?? DEFAULT_CONFIG.lyricPrefix,
                trackPrefix: found.trackPrefix ?? DEFAULT_CONFIG.trackPrefix,
                noLyricFallback: found.noLyricFallback ?? '',
                showProgressBar: found.showProgressBar !== false,
                pauseWhenNotPlaying: found.pauseWhenNotPlaying !== false,
                buttons: [...(found.buttons || [])],
                custom: { ...DEFAULT_CONFIG.custom, ...(found.custom || {}) },
              });
              lastSentKey = '';
              const desiredId = getDesiredClientId();
              if (desiredId && desiredId !== activeRpcClientId) {
                void connectRpc(desiredId);
              } else {
                void refreshAppMetadata(config.discordClientId);
                void tick(true);
              }
            } else if (action === 'delete') {
              const nextPresets = list.filter((p) => p.id !== data.id);
              saveConfigToFile({
                presets: nextPresets,
                activePresetId: config.activePresetId === data.id ? '' : config.activePresetId,
              });
              const desiredId = getDesiredClientId();
              if (desiredId && desiredId !== activeRpcClientId) {
                lastSentKey = '';
                void connectRpc(desiredId);
              } else {
                void refreshAppMetadata(config.discordClientId);
              }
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
            const oldAfkClientId = config.afk?.discordClientId || '';
            saveConfigToFile(data);

            // Sync changes into the active preset (excluding AFK)
            if (config.activePresetId && Array.isArray(config.presets)) {
              const pIdx = config.presets.findIndex((p) => p.id === config.activePresetId);
              if (pIdx >= 0) {
                const updatedPresets = [...config.presets];
                updatedPresets[pIdx] = {
                  ...updatedPresets[pIdx],
                  discordClientId: config.discordClientId,
                  mode: config.mode,
                  activityType: config.activityType,
                  statusDisplayType: config.statusDisplayType,
                  mediaSource: config.mediaSource,
                  lyricPrefix: config.lyricPrefix,
                  trackPrefix: config.trackPrefix,
                  noLyricFallback: config.noLyricFallback,
                  showProgressBar: config.showProgressBar,
                  pauseWhenNotPlaying: config.pauseWhenNotPlaying,
                  buttons: [...(config.buttons || [])],
                  custom: { ...(config.custom || {}) },
                };
                saveConfigToFile({ presets: updatedPresets });
              }
            }

            if (typeof data.openAtLogin === 'boolean') {
              globalThis.__xanyControls?.setOpenAtLogin?.(data.openAtLogin);
            }

            const desiredId = getDesiredClientId();
            if ((data.discordClientId && data.discordClientId !== oldClientId) || (desiredId && desiredId !== activeRpcClientId)) {
              console.log('🔄 Discord Client ID actualizado. Reconectando RPC...');
              void connectRpc(desiredId);
            } else {
              if ((config.afk?.discordClientId || '') !== oldAfkClientId) {
                void refreshAppMetadata(config.discordClientId);
              }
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
      activeHttpServer = server;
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
  getOpenAtLogin: () => Boolean(config.openAtLogin),
  getCloseBehavior: () => config.closeBehavior || 'minimize',
  getAlwaysOnTop: () => Boolean(config.alwaysOnTop),
  getPresets: () => config.presets || [],
  applyPreset: (id) => {
    const found = (config.presets || []).find((p) => p.id === id);
    if (!found) return;
    saveConfigToFile({
      activePresetId: found.id,
      discordClientId: found.discordClientId || config.discordClientId,
      mode: found.mode || 'custom',
      activityType: found.activityType ?? 0,
      statusDisplayType: found.statusDisplayType ?? 0,
      mediaSource: found.mediaSource || 'all',
      lyricPrefix: found.lyricPrefix ?? DEFAULT_CONFIG.lyricPrefix,
      trackPrefix: found.trackPrefix ?? DEFAULT_CONFIG.trackPrefix,
      noLyricFallback: found.noLyricFallback ?? '',
      showProgressBar: found.showProgressBar !== false,
      pauseWhenNotPlaying: found.pauseWhenNotPlaying !== false,
      buttons: [...(found.buttons || [])],
      custom: { ...DEFAULT_CONFIG.custom, ...(found.custom || {}) },
    });
    lastSentKey = '';
    const desiredId = getDesiredClientId();
    if (desiredId && desiredId !== activeRpcClientId) {
      void connectRpc(desiredId);
    } else {
      void refreshAppMetadata(config.discordClientId);
      void tick(true);
    }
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
  shutdown: () => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (smtcRestartTimer) {
      clearTimeout(smtcRestartTimer);
      smtcRestartTimer = null;
    }
    if (rpcReconnectTimer) {
      clearTimeout(rpcReconnectTimer);
      rpcReconnectTimer = null;
    }
    if (smtcDaemon) {
      try {
        smtcDaemon.kill('SIGKILL');
      } catch {}
      smtcDaemon = null;
    }
    if (rpc) {
      try {
        void rpc.destroy();
      } catch {}
      rpc = null;
      rpcReady = false;
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {}
    }
    sseClients.clear();
    if (activeHttpServer) {
      try {
        activeHttpServer.closeAllConnections?.();
        activeHttpServer.close();
      } catch {}
      activeHttpServer = null;
    }
  },
};

// Iniciar procesos
startSmtcDaemon();
globalThis.__xanyReady = startWebServer();
void connectRpc();
void refreshAppMetadata(config.discordClientId);
tickTimer = setInterval(() => void tick(), 650);
