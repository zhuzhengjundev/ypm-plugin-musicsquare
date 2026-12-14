// 皮卡丘的音乐站（MusicSquare）音源 for YesPlayMusic / JMusic.
//
// 接口来自 https://charlespikachu.github.io/musicsquare：
//   网易云  api.qijieya.cn 的 Meting 兼容接口（搜索 / 播放地址 / 歌词 / 封面）
//   酷我    oiapi.net 的 Kuwo 接口（搜索结果带封面、时长，详情带播放地址）
//   JOOX    apicx.asia 的接口（搜索结果，详情带播放链接与歌词）
//   QQ     站点原本用的是 tang.api.s01s.cn，该域名在部分网络下 80/443 都连不上，
//          这里改用 QQ 官方搜索 CGI + vkeys 的取链接口，效果与站点里的 QQ 音源一致
//
// 歌曲 id 自带音源前缀，stream()/lyrics() 只靠 id 就能路由：
//   ne:<网易云歌曲 id>
//   kw:<搜索关键词>:<该关键词结果中的序号>   酷我详情接口按关键词 + 序号取播放地址
//   jx:<搜索关键词>:<该关键词结果中的序号>   JOOX 同理

const METING = 'https://api.qijieya.cn/meting/';
const KUWO_API = 'https://oiapi.net/api/Kuwo';
const JOOX_API = 'https://apicx.asia/api/joox_music';
const JOOX_TOKEN = 'f84ao9lMF_q7husBWRfgUw';
const JOOX_BR = 4;
const QQ_SEARCH = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp';
const QQ_LINK = 'https://api.vkeys.cn/music/tencent/song/link';
const QQ_LYRIC = 'https://api.vkeys.cn/v2/music/tencent/lyric';
// soso 这个 CGI 带 Origin 头会返回 400，只发 Referer。
const QQ_HEADERS = { Referer: 'https://y.qq.com/' };

const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

const QUALITIES = ['standard', 'high', 'lossless'];

/** 插件设置里的音质优先于播放器请求的音质。 */
function qualityOf(requested) {
  const pref = host.setting('quality');
  if (QUALITIES.includes(pref)) return pref;
  return QUALITIES.includes(requested) ? requested : 'high';
}

function unavailable(message) {
  const e = new Error(message);
  e.code = 'unavailable';
  return e;
}

async function request(url, init = {}) {
  const r = await fetch(url, {
    ...init,
    headers: { 'User-Agent': UA, ...(init.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r;
}

async function getJSON(url, init) {
  const r = await request(url, init);
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('返回的不是 JSON');
  }
}

const getText = async (url) => (await request(url)).text();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 这几套公共接口被并发请求时会偶发返回空结果或 500，重试几次即可。 */
async function retry(work, accept, tries = 2) {
  let last;
  let value;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      value = await work();
      if (accept(value)) return value;
    } catch (e) {
      last = e;
      value = undefined;
    }
    if (attempt < tries - 1) await sleep(700);
  }
  if (value !== undefined) return value;
  throw last;
}

/** 一个音源不可达时不能拖住整个搜索页，超时后直接放弃该音源。 */
function bounded(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

function clean(value) {
  return String(value == null ? '' : value)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, '/')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function artistsOf(text) {
  const names = clean(text)
    .split(/[\/、,&]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return (names.length ? names : ['未知歌手']).map((name) => ({
    id: `artist:${name}`,
    name,
  }));
}

function extOf(url) {
  const path = String(url).split('?')[0];
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return ['mp3', 'flac', 'm4a', 'aac', 'ogg', 'wav'].includes(ext) ? ext : 'mp3';
}

function durationOf(value) {
  const text = clean(value);
  if (!text) return undefined;
  if (text.includes(':')) {
    const [m, s] = text.split(':');
    const ms = (Number(m) * 60 + Number(s)) * 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }
  const seconds = Number(text);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** 搜索时记下歌曲信息，酷我歌词要靠它去网易云按歌名匹配。 */
const seen = new Map();

function remember(track) {
  if (seen.size > 500) seen.delete(seen.keys().next().value);
  seen.set(track.id, track);
  return track;
}

// ───────────── 网易云 ─────────────

function metingParam(url, key) {
  try {
    return new URL(url, METING).searchParams.get(key) || '';
  } catch {
    return '';
  }
}

async function searchNetease(keyword, limit) {
  const url = `${METING}?type=search&id=${encodeURIComponent(keyword)}&limit=${limit}&server=netease`;
  const json = await retry(() => getJSON(url), (v) => Array.isArray(v) && v.length > 0, 3);
  if (!Array.isArray(json)) return [];
  const out = [];
  json.forEach((it, idx) => {
    const songId = metingParam(it.url, 'id');
    if (!songId) return;
    const track = {
      id: `ne:${songId}`,
      name: clean(it.name) || `${keyword} ${idx + 1}`,
      artists: artistsOf(it.artist),
      imageUrl: it.pic || undefined,
      url: `https://music.163.com/#/song?id=${songId}`,
    };
    out.push(remember(track));
  });
  return out;
}

/** Meting 的 url 接口是 302 跳 CDN，用 HEAD 只取 Location，避免把音频当响应体下载。 */
async function locationOf(url) {
  try {
    const r = await fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(15000),
    });
    const loc = r.headers.get('location');
    return loc ? new URL(loc, url).toString() : '';
  } catch {
    return '';
  }
}

async function streamNetease(songId, quality) {
  const brs =
    quality === 'lossless' ? ['999', '320', '128'] : quality === 'standard' ? ['128'] : ['320', '128'];
  for (const br of brs) {
    const url = `${METING}?server=netease&type=url&id=${encodeURIComponent(songId)}&br=${br}`;
    const direct = await locationOf(url);
    if (direct) {
      const label = br === '999' ? 'lossless' : br === '320' ? 'high' : 'standard';
      return { url: direct, type: extOf(direct), quality: label };
    }
  }
  // 解析失败时把跳转地址直接交给播放器，让它自己跟 302。
  return {
    url: `${METING}?server=netease&type=url&id=${encodeURIComponent(songId)}&br=${brs[0]}`,
    type: 'mp3',
    quality,
  };
}

async function lyricsNetease(songId) {
  try {
    const lrc = await getText(`${METING}?server=netease&type=lrc&id=${encodeURIComponent(songId)}`);
    return lrc && lrc.includes('[') ? { lrc } : {};
  } catch {
    return {};
  }
}

/** 酷我没有歌词接口，按歌名 + 歌手去网易云找一首同名的取歌词，失败就留空。 */
async function lyricsFromNetease(name, artist) {
  const query = [name, artist].filter(Boolean).join(' ').trim();
  if (!query) return {};
  try {
    const list = await getJSON(
      `${METING}?type=search&id=${encodeURIComponent(query)}&limit=3&server=netease`,
    );
    if (!Array.isArray(list)) return {};
    const want = loose(name);
    for (const it of list) {
      if (loose(it.name) !== want) continue;
      const songId = metingParam(it.url, 'id');
      if (!songId) continue;
      const got = await lyricsNetease(songId);
      if (got.lrc) return got;
    }
  } catch {
    // 歌词是可选内容，失败不报错。
  }
  return {};
}

function loose(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[（(\[【].*?[）)\]】]/g, '')
    .replace(/[^\u4e00-\u9fffa-z0-9]+/g, '');
}

// ───────────── QQ 音乐 ─────────────

const QQ_QUALITY = {
  lossless: [10, 9, 8, 6],
  high: [8, 9, 10, 6],
  standard: [6, 8],
};
const QQ_BITRATE = { 6: 128, 8: 320, 9: 306 };

function qqCover(albumMid) {
  return albumMid
    ? `https://y.gtimg.cn/music/photo_new/T002R800x800M000${albumMid}.jpg`
    : undefined;
}

async function searchQQ(keyword, limit) {
  const url = `${QQ_SEARCH}?p=1&n=${limit}&w=${encodeURIComponent(
    keyword,
  )}&format=json&cr=1&new_json=1`;
  const json = await retry(() => getJSON(url, { headers: QQ_HEADERS }), () => true);
  const list = json?.data?.song?.list || [];
  const out = [];
  list.forEach((item) => {
    const songMid = String(item.songmid || item.mid || '');
    if (!songMid) return;
    const albumMid = String(item.albummid || item.album?.mid || '');
    const singers = (item.singer || []).filter((s) => s?.name);
    const track = {
      id: `qq:${songMid}`,
      name: clean(item.songname || item.title || item.name) || '未知曲目',
      artists: singers.length
        ? singers.map((s) => ({ id: `artist:${s.mid || s.name}`, name: clean(s.name) }))
        : artistsOf(''),
      album: albumMid
        ? {
            id: `qqalbum:${albumMid}`,
            name: clean(item.albumname || item.album?.title || item.album?.name),
            imageUrl: qqCover(albumMid),
          }
        : undefined,
      duration: Number(item.interval) > 0 ? Number(item.interval) * 1000 : undefined,
      imageUrl: qqCover(albumMid),
      url: `https://y.qq.com/n/ryqq/songDetail/${songMid}`,
    };
    out.push(remember(track));
  });
  return out;
}

async function streamQQ(songMid, quality) {
  for (const level of QQ_QUALITY[quality] || QQ_QUALITY.high) {
    let json;
    try {
      json = await getJSON(`${QQ_LINK}?mid=${encodeURIComponent(songMid)}&quality=${level}`, {
        headers: QQ_HEADERS,
      });
    } catch {
      continue;
    }
    const url = String(json?.data?.url || '');
    if (!/^https?:/.test(url)) continue;
    const type = extOf(url);
    return {
      url,
      type,
      bitRate: QQ_BITRATE[level],
      quality: type === 'flac' ? 'lossless' : level === 8 ? 'high' : 'standard',
    };
  }
  throw unavailable('QQ 音乐这首没有公开音源（可能是会员曲目）');
}

async function lyricsQQ(songMid) {
  try {
    const json = await getJSON(`${QQ_LYRIC}?mid=${encodeURIComponent(songMid)}`, {
      headers: QQ_HEADERS,
    });
    const lrc = String(json?.data?.lrc || '').replace(/\r/g, '');
    return lrc.trim() ? { lrc } : {};
  } catch {
    return {};
  }
}

// ───────────── 酷我 ─────────────

async function searchKuwo(keyword, limit) {
  const url = `${KUWO_API}?msg=${encodeURIComponent(keyword)}&page=1&limit=${limit}`;
  const json = await retry(() => getJSON(url), () => true);
  // 新接口把列表放在 data.items，旧接口直接给 data 数组。
  const items = Array.isArray(json?.data?.items)
    ? json.data.items
    : Array.isArray(json?.data)
      ? json.data
      : [];
  const out = [];
  items.forEach((it, idx) => {
    const name = clean(it.song || it.name);
    if (!name) return;
    const rid = String(it.rid || it.id || '').replace(/^MUSIC_/, '');
    const track = {
      id: `kw:${encodeURIComponent(keyword)}:${idx + 1}`,
      name,
      artists: artistsOf(it.singer || it.artist),
      album: it.album ? { id: `kwalbum:${rid || idx + 1}`, name: clean(it.album) } : undefined,
      duration: durationOf(it.time),
      imageUrl: it.picture || undefined,
      url: rid ? `https://www.kuwo.cn/play_detail/${rid}` : undefined,
    };
    out.push(remember(track));
  });
  return out;
}

async function kuwoDetail(keyword, index, quality) {
  const br = quality === 'lossless' ? 1 : quality === 'standard' ? 0 : 3;
  const url = `${KUWO_API}?msg=${encodeURIComponent(keyword)}&n=${encodeURIComponent(index)}&br=${br}`;
  const json = await retry(() => getJSON(url), (v) => !!v?.data && !Array.isArray(v.data));
  const data = json?.data;
  if (!data || Array.isArray(data)) throw new Error('酷我详情接口没有返回数据');
  return data;
}

async function streamKuwo(keyword, index, quality) {
  const d = await kuwoDetail(keyword, index, quality);
  if (!d.url) throw unavailable('酷我没有这首歌的可播放地址');
  return {
    url: d.url,
    type: d.format ? String(d.format).toLowerCase() : extOf(d.url),
    quality: String(d.level || '').toLowerCase() === 'ff' ? 'lossless' : quality,
  };
}

// ───────────── JOOX ─────────────

const JOOK_ORDER = {
  lossless: ['母带无损', '无损FLAC', 'Hi-Res无损', 'Atmos全景声'],
  high: ['OGG 320', 'MP3 320', 'AAC 192'],
  standard: ['OGG 192', 'MP3 128', 'AAC 96', 'AAC 48'],
};
const JOOX_FALLBACK = [
  '母带无损',
  '无损FLAC',
  'Hi-Res无损',
  'Atmos全景声',
  'OGG 320',
  'MP3 320',
  'AAC 192',
  'OGG 192',
  'MP3 128',
  'AAC 96',
  'AAC 48',
];

async function searchJoox(keyword, limit) {
  const url = `${JOOX_API}?msg=${encodeURIComponent(keyword)}&token=${encodeURIComponent(
    JOOX_TOKEN,
  )}&br=${JOOX_BR}`;
  const json = await retry(() => getJSON(url), (v) => v?.code === 200 && !!v.data);
  const songs = json && json.code === 200 && Array.isArray(json.data?.songs) ? json.data.songs : [];
  const out = [];
  songs.slice(0, limit).forEach((it, idx) => {
    const name = clean(it['歌曲名称']);
    if (!name) return;
    const track = {
      id: `jx:${encodeURIComponent(keyword)}:${idx + 1}`,
      name,
      artists: artistsOf(it['歌手']),
      album: it['专辑'] ? { id: `jxalbum:${idx + 1}`, name: clean(it['专辑']) } : undefined,
      duration: durationOf(it['时长']),
    };
    out.push(remember(track));
  });
  return out;
}

const jooxCache = new Map();

async function jooxDetail(keyword, index) {
  const key = `${keyword}|${index}`;
  const hit = jooxCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
  const url = `${JOOX_API}?msg=${encodeURIComponent(keyword)}&n=${encodeURIComponent(
    index,
  )}&token=${encodeURIComponent(JOOX_TOKEN)}&br=${JOOX_BR}`;
  const json = await retry(() => getJSON(url), (v) => v?.code === 200 && !!v.data);
  if (!json || json.code !== 200 || !json.data) throw new Error('JOOX 详情接口没有返回数据');
  if (jooxCache.size > 60) jooxCache.delete(jooxCache.keys().next().value);
  jooxCache.set(key, { at: Date.now(), data: json.data });
  return json.data;
}

async function streamJoox(keyword, index, quality) {
  const d = await jooxDetail(keyword, index);
  const links = d['播放链接'] || {};
  const names = [...(JOOK_ORDER[quality] || []), ...JOOX_FALLBACK];
  for (const name of names) {
    const url = links[name];
    if (!url) continue;
    const lossless = /母带|无损|flac|hi-res|atmos/i.test(name) || /\.flac(?:\?|$)/i.test(url);
    return { url, type: extOf(url), quality: lossless ? 'lossless' : quality };
  }
  throw unavailable('JOOX 没有这首歌的可播放地址');
}

// ───────────── 导出的操作 ─────────────

const SOURCES = [
  { setting: 'src_netease', label: '网易云', search: searchNetease },
  { setting: 'src_qq', label: 'QQ 音乐', search: searchQQ },
  { setting: 'src_kuwo', label: '酷我', search: searchKuwo },
  { setting: 'src_joox', label: 'JOOX', search: searchJoox },
];

export async function search({ query, kind = 'tracks', offset = 0 }) {
  const keyword = String(query || '').trim();
  if (!keyword || kind !== 'tracks') return { tracks: [] };
  // 三个音源都只有第一页，翻页时直接结束。
  if (offset > 0) return { tracks: [], more: false };
  const enabled = SOURCES.filter((s) => host.setting(s.setting) !== 'off');
  const lists = await Promise.all(
    enabled.map((s) => bounded(s.search(keyword, 10), 9000).catch(() => [])),
  );
  return { tracks: lists.flat(), more: false };
}

// 搜索关键词在 id 里是 encodeURIComponent 过的，取出来要先还原再拼请求。
function decodePart(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export async function stream({ id, quality }) {
  const q = qualityOf(quality);
  const parts = String(id).split(':');
  const scheme = parts.shift();
  if (scheme === 'ne') return streamNetease(parts.join(':'), q);
  if (scheme === 'qq') return streamQQ(parts.join(':'), q);
  if (scheme === 'kw') return streamKuwo(decodePart(parts[0]), parts[1], q);
  if (scheme === 'jx') return streamJoox(decodePart(parts[0]), parts[1], q);
  throw unavailable('未知音源');
}

export async function lyrics({ id }) {
  const parts = String(id).split(':');
  const scheme = parts.shift();
  if (scheme === 'ne') return lyricsNetease(parts.join(':'));
  if (scheme === 'qq') return lyricsQQ(parts.join(':'));
  if (scheme === 'jx') {
    const d = await jooxDetail(decodePart(parts[0]), parts[1]);
    return d['歌词内容'] ? { lrc: d['歌词内容'] } : {};
  }
  if (scheme === 'kw') {
    const track = seen.get(id);
    return track ? lyricsFromNetease(track.name, track.artists?.[0]?.name) : {};
  }
  return {};
}

export function hotSearches() {
  return ['周杰伦', '林俊杰', '陈奕迅', '晴天', '夜曲', '稻香', '孤勇者', '起风了'];
}

export async function testConnection({ settings } = {}) {
  const on = (key) => (settings?.[key] ?? '') !== 'off';
  const results = [];
  for (const source of SOURCES) {
    if (!on(source.setting)) continue;
    try {
      await bounded(source.search('晴天', 1), 15000);
      results.push(`${source.label} ✓`);
    } catch (e) {
      results.push(`${source.label} ✗ ${String(e?.message || '').slice(0, 30)}`);
    }
  }
  return results.length ? results.join(' · ') : '所有音源都已关闭';
}

