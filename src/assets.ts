// Reading one local file that the config names: the logo, a font, the custom stylesheet.
//
// The same rules for all of them. The value is a path relative to the config file, never a
// URL. The file has to be inside the config's directory, as written and as the file system
// resolves it, a regular file, and no larger than its limit. It is read once.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';

/** What is wrong with the field, as the rest of a sentence that starts with the field name. Never a directory. */
export class AssetError extends Error {}

export interface AssetRules {
  /** "an image file", "a font file", "a stylesheet". */
  noun: string;
  /** Lowercase, with the dot. */
  extensions: string[];
  /** "must end in .png, .svg, .webp, .jpg or .jpeg". */
  extensionsText: string;
  maxBytes: number;
  /** "200 KB". */
  maxText: string;
}

/** The extension as written, lowercase, and the bytes. Every refusal is an `AssetError`. */
export function readAsset(value: unknown, dir: string | undefined, rules: AssetRules): { extension: string; body: Buffer } {
  const no = (problem: string): never => {
    throw new AssetError(problem);
  };
  if (typeof value !== 'string' || !value.trim() || value.length > 300 || /[\u0000-\u001f\u007f]/.test(value)) {
    return no(`must be the path of ${rules.noun}, relative to the config file`);
  }
  // Never a URL: the page loads nothing from another host.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//') || value.startsWith('\\\\')) {
    return no('must be a local file, not a URL. The page loads nothing from another host');
  }
  if (isAbsolute(value)) return no('must be a path relative to the config file');
  const extension = extname(value).toLowerCase();
  if (!rules.extensions.includes(extension)) return no(rules.extensionsText);
  if (dir === undefined) return no('needs a config file, because the path is relative to it');

  const inside = (root: string, path: string): boolean => {
    const rel = relative(root, path);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  const outside = 'must be inside the directory of the config file';
  // As written first, so a path with `..` in it is refused before the file system is asked anything.
  const written = resolve(dir, value);
  if (!inside(resolve(dir), written)) return no(outside);
  // Then as the file system resolves it, so a symlink cannot lead out either.
  let real: string;
  let root: string;
  try {
    root = realpathSync(dir);
    real = realpathSync(written);
  } catch {
    return no('names a file that does not exist');
  }
  if (!inside(root, real)) return no(outside);

  let body: Buffer;
  try {
    const stat = statSync(real);
    if (stat.isDirectory()) return no('must be a file, not a directory');
    if (!stat.isFile()) return no('must be a regular file');
    if (stat.size > rules.maxBytes) return no(`must be at most ${rules.maxText}`);
    body = readFileSync(real);
  } catch (err) {
    if (err instanceof AssetError) throw err;
    return no('names a file that cannot be read');
  }
  if (body.length > rules.maxBytes) return no(`must be at most ${rules.maxText}`);
  return { extension, body };
}
