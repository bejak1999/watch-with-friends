import { isSafeToFetch } from './ssrf';
import type { MediaItem } from '../types';

/**
 * A page this server cannot play from: no embed, no file, no known provider.
 * It becomes an `external` item, which every viewer opens for themselves in the
 * sync window (see userscript/wwf-sync.user.js). All the server contributes is
 * a decent title and picture for the queue.
 */

const MAX_HTML = 400_000;
const FETCH_MS = 6000;

/** The page behind a pasted link, or null when it is not a web address at all. */
export function pageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (/\s/.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // "hello" parses as a host; without a dot it is a typo, not a site.
  if (!url.hostname.includes('.') && url.hostname !== 'localhost' && !url.hostname.startsWith('[')) return null;
  // Credentials in a link would be shown to, and used by, everybody in the room.
  url.username = '';
  url.password = '';
  const out = url.toString();
  return out.length <= 2000 ? out : null;
}

/** What an external video is called until somebody knows better. */
export function fallbackTitle(pageAddress: string): string {
  const url = new URL(pageAddress);
  const host = url.hostname.replace(/^www\./, '');
  let last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    last = decodeURIComponent(last);
  } catch {
    /* keep it encoded */
  }
  last = last.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[-_+]+/g, ' ').trim();
  return (last ? `${last} (${host})` : host).slice(0, 300);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? whole;
    const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
  });
}

/** `<meta property="og:title" content="…">`, attributes in either order. */
function meta(html: string, name: string): string | null {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const key = tag.match(/\b(?:property|name|itemprop)\s*=\s*["']?([^"'\s>]+)/i)?.[1];
    if (key?.toLowerCase() !== name) continue;
    const content = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const value = decodeEntities(content?.[1] ?? content?.[2] ?? '').replace(/\s+/g, ' ').trim();
    if (value) return value;
  }
  return null;
}

export function readPage(html: string, pageAddress: string): Partial<MediaItem> {
  const title =
    meta(html, 'og:title') ??
    meta(html, 'twitter:title') ??
    (decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim() || null);
  const site = meta(html, 'og:site_name');
  const seconds = Number(meta(html, 'og:video:duration') ?? meta(html, 'video:duration'));

  let thumbnail: string | null = null;
  const image = meta(html, 'og:image') ?? meta(html, 'twitter:image');
  if (image) {
    try {
      const resolved = new URL(image, pageAddress);
      if (/^https?:$/.test(resolved.protocol) && resolved.toString().length <= 1000) thumbnail = resolved.toString();
    } catch {
      /* no picture then */
    }
  }

  return {
    ...(title ? { title: title.slice(0, 300) } : {}),
    ...(site ? { author: site.slice(0, 200) } : {}),
    ...(Number.isFinite(seconds) && seconds > 0 && seconds < 86400 * 7 ? { duration: Math.round(seconds) } : {}),
    thumbnail,
  };
}

/** Every hop is checked: a public page may redirect into the local network. */
async function fetchHtml(address: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_MS);
  try {
    let at = address;
    for (let hop = 0; hop < 4; hop++) {
      if (!(await isSafeToFetch(at)).safe) return null;
      const res = await fetch(at, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { accept: 'text/html', 'accept-language': 'de,en;q=0.8' },
      });
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (next) {
        await res.body?.cancel();
        at = new URL(next, at).toString();
        continue;
      }
      if (!res.ok || !/html/i.test(res.headers.get('content-type') ?? '') || !res.body) {
        await res.body?.cancel();
        return null;
      }
      const decoder = new TextDecoder();
      let html = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        html += decoder.decode(chunk, { stream: true });
        if (html.length > MAX_HTML) break;
      }
      return html;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function externalItem(raw: string): Promise<MediaItem | null> {
  const url = pageUrl(raw);
  if (!url) return null;
  const html = await fetchHtml(url);
  return {
    source: 'external',
    sourceId: url,
    url,
    title: fallbackTitle(url),
    author: new URL(url).hostname.replace(/^www\./, ''),
    duration: null,
    thumbnail: null,
    ...(html ? readPage(html, url) : {}),
  };
}
