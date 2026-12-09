/** Tiny glob matcher: `*` (no slash), `**` (anything), `?` (one char). Case-insensitive. */
export function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*';
        i++;
        if (pattern[i + 1] === '/') i++; // `**/` matches zero or more dirs
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

export function globMatch(pattern: string, value: string): boolean {
  return globToRegExp(pattern).test(value);
}

export function hasGlob(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

export interface AssetLike {
  name: string;
  size?: number;
  browser_download_url: string;
  digest?: string | null;
}

export interface AssetMatch<T extends AssetLike> {
  asset?: T;
  matches: T[];
  error?: string;
}

/** Choose exactly one release asset by glob. Ambiguity is an error, never a silent guess. */
export function matchAsset<T extends AssetLike>(assets: T[], pattern: string, exclude: string[] = []): AssetMatch<T> {
  const include = globToRegExp(pattern);
  const excludes = exclude.map(globToRegExp);
  const matches = assets.filter((a) => include.test(a.name) && !excludes.some((x) => x.test(a.name)));
  if (matches.length === 1) return { asset: matches[0], matches };
  if (matches.length === 0) {
    return { matches, error: `no release asset matches "${pattern}" (have: ${assets.map((a) => a.name).join(', ') || 'none'})` };
  }
  return { matches, error: `pattern "${pattern}" is ambiguous, matched: ${matches.map((a) => a.name).join(', ')}` };
}
