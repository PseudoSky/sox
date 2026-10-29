import { describe, expect, it, vi } from 'vitest';
import { URL_MAX_EXPANDED, URL_MAX_ROOTS } from './limits';
import { emptyUrlState, parseUrl, serializeUrl, urlStateFromStore, type UrlState } from './url';

const canon = (u: string): string => serializeUrl(parseUrl(u));

const SAMPLES = [
  '',
  '?s=memory',
  's=code%3Asox-ecosystem&n=mem%3Aab12&q=hello+world&hk=claim,episode&hr=RELATES_TO&x=c1,c2&f=n1%3Aa:2:out,n2:1:both&v=table&cam=0.25,0.75,0.5',
  '?v=graph&s=a&unknown=1&other=two&unknown=3',
  '?cam=0.123456,2,0.0005&hk=b,a,b&x=c1,c2,c1',
  '?f=bad,n1:9:both,n1:1:sideways,ok:3:in&cam=1,2&v=nonsense&s=&q=',
  '?s=%E0%A4%A&n=ok',
  '?k&hk=%2Cweird%2C,plain',
];

describe('URL state', () => {
  it('9ff9ba0e AC-UI22 serializeUrl(parseUrl(u)) is idempotent for every sample', () => {
    for (const u of SAMPLES) {
      const once = canon(u);
      expect(canon(once)).toBe(once);
      expect(canon(`?${once}`)).toBe(once);
      expect(parseUrl(once)).toEqual(parseUrl(u));
    }
  });

  it('9ff9ba0e AC-UI22 parse then serialize yields the canonical parameter order and omits defaults', () => {
    expect(canon('?v=graph&q=x&s=a&n=b')).toBe('s=a&n=b&q=x');
    expect(canon('?v=table')).toBe('v=table');
    expect(canon('')).toBe('');
  });

  it('9ff9ba0e AC-UI22 unknown parameters are preserved in order after the known ones; invalid values are dropped', () => {
    expect(canon('?zz=1&s=a&aa=2&v=bad&cam=1,2')).toBe('s=a&zz=1&aa=2');
    expect(parseUrl('?zz=1&zz=2').extra).toEqual([['zz', '1'], ['zz', '2']]);
  });

  it('9ff9ba0e AC-UI22 ids containing separators and percent signs survive a round trip', () => {
    const state: UrlState = {
      ...emptyUrlState(),
      s: 'code:repo/with space',
      n: 'a|b&c=d,e%f',
      x: ['x:1,2', 'y'],
      f: [{ id: 'n:1', depth: 2, dir: 'in' }],
      hk: ['k,1'],
    };
    const back = parseUrl(serializeUrl(state));
    expect(back).toEqual(state);
  });

  it('9ff9ba0e AC-UI22 camera is rounded to three decimals and must be three finite numbers with a positive ratio', () => {
    expect(parseUrl('cam=0.12349,2,0.5').cam).toEqual({ x: 0.123, y: 2, ratio: 0.5 });
    expect(serializeUrl(parseUrl('cam=0.12349,2,0.5'))).toBe('cam=0.123,2.000,0.500');
    expect(parseUrl('cam=1,2,0').cam).toBeNull();
    expect(parseUrl('cam=1,2,x').cam).toBeNull();
    expect(parseUrl('cam=1,2').cam).toBeNull();
  });

  it('9ff9ba0e AC-UI22 expanded communities are capped at 20 and neighbourhood roots at 10, dropping the oldest', () => {
    const x = Array.from({ length: 25 }, (_, i) => `c${i}`);
    const f = Array.from({ length: 14 }, (_, i) => `n${i}:1:both`);
    const u = parseUrl(`x=${x.join(',')}&f=${f.join(',')}`);
    expect(u.x).toHaveLength(URL_MAX_EXPANDED);
    expect(u.x[0]).toBe('c5');
    expect(u.f).toHaveLength(URL_MAX_ROOTS);
    expect(u.f[0]?.id).toBe('n4');
    expect(canon(serializeUrl(u))).toBe(serializeUrl(u));
  });

  it('9ff9ba0e AC-UI22 hidden kinds and rels are sorted and de-duplicated so the URL is stable', () => {
    expect(parseUrl('hk=b,a,b&hr=z,y').hk).toEqual(['a', 'b']);
    expect(canon('hk=b,a,b&hr=z,y')).toBe('hk=a,b&hr=y,z');
  });

  it('9ff9ba0e AC-UI22 the store projection omits the default camera and keeps expansion order oldest first', () => {
    const base = {
      activeSourceId: 'memory',
      selectedId: null,
      searchQuery: '',
      hiddenKinds: [],
      hiddenRels: [],
      expansions: {
        c9: { memberIds: [], hidMeta: 'c9', seq: 5, touched: 5 },
        c1: { memberIds: [], hidMeta: 'c1', seq: 9, touched: 9 },
      },
      roots: {},
      view: 'graph' as const,
      camera: { x: 0.5, y: 0.5, ratio: 1, angle: 0 },
    };
    const u = urlStateFromStore(base);
    expect(u.x).toEqual(['c9', 'c1']);
    expect(u.cam).toBeNull();
    expect(serializeUrl(u)).toBe('s=memory&x=c9,c1');
    const moved = urlStateFromStore({ ...base, camera: { x: 0.4, y: 0.6, ratio: 0.25, angle: 0 } });
    expect(serializeUrl(moved)).toContain('cam=0.400,0.600,0.250');
  });
});

describe('malformed values are traced, not swallowed (m5)', () => {
  it('9ff9ba0e AC-UI22 a malformed percent sequence is dropped and traced with console.warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(parseUrl('?n=%E0%A4%A&s=ok').n).toBeNull();
      expect(parseUrl('?n=%E0%A4%A&s=ok').s).toBe('ok');
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]?.[0])).toContain('graph-explorer');
    } finally {
      warn.mockRestore();
    }
  });
});
