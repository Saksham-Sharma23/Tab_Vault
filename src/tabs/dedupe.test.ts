import { describe, expect, it } from 'vitest';
import { dedupeByUrl, isInternalUrl, normalizeUrl, splitAgainst } from './dedupe';

const same = (a: string, b: string) => normalizeUrl(a) === normalizeUrl(b);

describe('normalizeUrl', () => {
  it('treats case differences in scheme and host as the same link', () => {
    expect(same('HTTPS://Example.COM/Path', 'https://example.com/Path')).toBe(true);
  });

  it('keeps path case, which servers may treat as significant', () => {
    expect(same('https://example.com/Path', 'https://example.com/path')).toBe(false);
  });

  it('ignores a default port', () => {
    expect(same('https://example.com:443/a', 'https://example.com/a')).toBe(true);
    expect(same('http://example.com:80/a', 'http://example.com/a')).toBe(true);
  });

  it('respects a non-default port', () => {
    expect(same('http://example.com:8080/a', 'http://example.com/a')).toBe(false);
  });

  it('ignores a bare trailing slash on the root', () => {
    expect(same('https://example.com/', 'https://example.com')).toBe(true);
  });

  it('does not ignore a trailing slash deeper in the path', () => {
    // /a/ and /a can genuinely be different resources, so this stays a real difference.
    expect(same('https://example.com/a/', 'https://example.com/a')).toBe(false);
  });

  it('strips campaign parameters', () => {
    expect(
      same('https://example.com/a?utm_source=x&utm_medium=y', 'https://example.com/a'),
    ).toBe(true);
    expect(same('https://example.com/a?fbclid=123', 'https://example.com/a')).toBe(true);
    expect(same('https://youtu.be/abc?si=xyz', 'https://youtu.be/abc')).toBe(true);
  });

  it('keeps parameters that select content', () => {
    expect(same('https://example.com/search?q=tabs', 'https://example.com/search')).toBe(false);
    expect(
      same('https://youtube.com/watch?v=aaa', 'https://youtube.com/watch?v=bbb'),
    ).toBe(false);
  });

  it('ignores parameter order', () => {
    expect(same('https://example.com/a?b=2&a=1', 'https://example.com/a?a=1&b=2')).toBe(true);
  });

  it('keeps the fragment, because SPAs route on it', () => {
    expect(same('https://app.test/#/inbox', 'https://app.test/#/sent')).toBe(false);
    expect(same('https://app.test/#/inbox', 'https://app.test/#/inbox')).toBe(true);
  });

  it('leaves non-http schemes alone rather than mangling them', () => {
    expect(normalizeUrl('file:///D:/Notes/a.pdf')).toBe('file:///d:/notes/a.pdf');
  });

  it('does not throw on unparseable input', () => {
    expect(normalizeUrl('not a url')).toBe('not a url');
    expect(normalizeUrl('   ')).toBe('');
  });
});

describe('isInternalUrl', () => {
  it('rejects browser and extension pages', () => {
    for (const url of [
      'chrome://extensions',
      'chrome-extension://abc/popup.html',
      'about:blank',
      'devtools://devtools/bundled/x.html',
      'edge://settings',
      'view-source:https://example.com',
      '',
    ]) {
      expect(isInternalUrl(url)).toBe(true);
    }
  });

  it('accepts real pages, including local files', () => {
    for (const url of ['https://example.com', 'http://localhost:3000', 'file:///D:/a.pdf']) {
      expect(isInternalUrl(url)).toBe(false);
    }
  });
});

describe('dedupeByUrl', () => {
  it('keeps the first of each distinct link', () => {
    const out = dedupeByUrl([
      { url: 'https://a.test', title: 'first' },
      { url: 'https://a.test/?utm_source=n', title: 'second' },
      { url: 'https://b.test', title: 'third' },
    ]);
    expect(out.map((e) => e.title)).toEqual(['first', 'third']);
  });
});

describe('splitAgainst', () => {
  it('reports duplicates instead of silently dropping them', () => {
    const { fresh, duplicates } = splitAgainst(
      [{ url: 'https://a.test' }, { url: 'https://b.test' }, { url: 'https://a.test/' }],
      new Set([normalizeUrl('https://b.test')]),
    );
    expect(fresh.map((e) => e.url)).toEqual(['https://a.test']);
    expect(duplicates.map((e) => e.url)).toEqual(['https://b.test', 'https://a.test/']);
  });

  it('deduplicates within the incoming batch as well as against the vault', () => {
    const { fresh } = splitAgainst(
      [{ url: 'https://a.test' }, { url: 'https://a.test?utm_medium=x' }],
      new Set(),
    );
    expect(fresh).toHaveLength(1);
  });
});
