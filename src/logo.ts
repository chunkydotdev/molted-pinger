// The logo of the public status page: one local image file, named in `public.logo`.
//
// It is read once, when the config is loaded, and held in memory. What is kept is its bytes,
// its type and a path made from a hash of the bytes. Where the file lives is not kept, so
// nothing that is served later can say it.
import { createHash } from 'node:crypto';
import { AssetError, readAsset } from './assets.ts';

/** 200 KB. A logo is drawn at 28 pixels high, and it is held in memory and sent to every first visitor. */
export const LOGO_MAX_BYTES = 200 * 1024;

export interface Logo {
  /** The one path the public listener serves it at: `/logo-<16 hex of its sha256>.<ext>`. */
  path: string;
  contentType: string;
  body: Buffer;
  /** PNG and SVG are also used as the page's favicon. */
  favicon: boolean;
}

/** What is wrong with `public.logo`, as the rest of a sentence that starts with the field name. */
export { AssetError as LogoError };

type Kind = 'png' | 'svg' | 'webp' | 'jpg';
const KINDS: Record<Kind, { contentType: string; label: string; favicon: boolean }> = {
  png: { contentType: 'image/png', label: 'a PNG', favicon: true },
  svg: { contentType: 'image/svg+xml', label: 'an SVG', favicon: true },
  webp: { contentType: 'image/webp', label: 'a WebP', favicon: false },
  jpg: { contentType: 'image/jpeg', label: 'a JPEG', favicon: false },
};
const BY_EXTENSION: Record<string, Kind> = { '.png': 'png', '.svg': 'svg', '.webp': 'webp', '.jpg': 'jpg', '.jpeg': 'jpg' };

/** The paths a logo can have. The renderer and the listener both check against this. */
export const LOGO_PATH = /^\/logo-[0-9a-f]{16}\.(png|svg|webp|jpg)$/;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * An SVG document: text in UTF-8 whose root element is `svg` and is closed. This is a check
 * of the shape, not an XML parser. A document type with an internal subset (entities) is
 * refused, because nothing drawn as a logo needs one.
 */
function isSvg(body: Buffer): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return false;
  }
  if (text.includes('\u0000')) return false;
  let s = text;
  // The prolog: an XML declaration, comments and a document type may come before the root.
  for (;;) {
    s = s.trimStart();
    if (s.startsWith('<?xml')) {
      const end = s.indexOf('?>');
      if (end < 0) return false;
      s = s.slice(end + 2);
    } else if (s.startsWith('<!--')) {
      const end = s.indexOf('-->');
      if (end < 0) return false;
      s = s.slice(end + 3);
    } else if (/^<!DOCTYPE\s/i.test(s)) {
      const end = s.indexOf('>');
      if (end < 0 || s.slice(0, end).includes('[')) return false;
      s = s.slice(end + 1);
    } else {
      break;
    }
  }
  if (!/^<svg[\s>/]/.test(s)) return false;
  // After the root only white space and comments may follow.
  s = s.trimEnd();
  while (s.endsWith('-->')) {
    const start = s.lastIndexOf('<!--');
    if (start < 0) return false;
    s = s.slice(0, start).trimEnd();
  }
  return /<\/svg\s*>$/.test(s) || /^<svg[^<>]*\/>$/.test(s);
}

function isKind(kind: Kind, body: Buffer): boolean {
  if (kind === 'png') return body.length > 16 && body.subarray(0, 8).equals(PNG_MAGIC) && body.toString('latin1', 12, 16) === 'IHDR';
  if (kind === 'jpg') return body.length > 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
  if (kind === 'webp') return body.length > 12 && body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP';
  return isSvg(body);
}

/**
 * Read and check the logo. `value` is `public.logo` as written and `dir` is the directory of
 * the config file. Every refusal is a `LogoError`, and none of them names a directory.
 * The path rules are the ones every file named in the config shares (`src/assets.ts`).
 */
export function loadLogo(value: unknown, dir: string | undefined): Logo {
  const { extension, body } = readAsset(value, dir, {
    noun: 'an image file', extensions: Object.keys(BY_EXTENSION), extensionsText: 'must end in .png, .svg, .webp, .jpg or .jpeg', maxBytes: LOGO_MAX_BYTES, maxText: '200 KB',
  });
  const kind = BY_EXTENSION[extension]!;
  const k = KINDS[kind];
  if (!isKind(kind, body)) {
    throw new AssetError(kind === 'svg'
      ? `is not an SVG image, although its name ends in ${extension}. It has to be text with one svg element as its root`
      : `is not ${k.label} image, although its name ends in ${extension}`);
  }
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 16);
  return { path: `/logo-${hash}.${kind}`, contentType: k.contentType, body, favicon: k.favicon };
}
