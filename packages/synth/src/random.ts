// Seeded randomness and programmatic placeholder text. No hand-written prose:
// names and notes are assembled from lorem ipsum words at generation time.

export type Rng = {
  next(): number;
  int(min: number, maxInclusive: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
  bytes(n: number): Uint8Array;
  shuffle<T>(items: T[]): T[];
};

/** mulberry32: small, fast, deterministic. */
export function createRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rng: Rng = {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (items) => {
      if (items.length === 0) throw new Error("pick from empty list");
      return items[Math.floor(next() * items.length)]!;
    },
    chance: (p) => next() < p,
    bytes: (n) => {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = Math.floor(next() * 256);
      return out;
    },
    shuffle: (items) => {
      for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [items[i], items[j]] = [items[j]!, items[i]!];
      }
      return items;
    },
  };
  return rng;
}

const LOREM = (
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore " +
  "et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip " +
  "ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum fugiat nulla " +
  "pariatur excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim " +
  "id est laborum"
).split(" ");

const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

export function loremWords(rng: Rng, n: number): string {
  return Array.from({ length: n }, () => rng.pick(LOREM)).join(" ");
}

export function loremSentence(rng: Rng, minWords = 6, maxWords = 14): string {
  return `${cap(loremWords(rng, rng.int(minWords, maxWords)))}.`;
}

export function loremParagraph(rng: Rng, sentences: number): string {
  return Array.from({ length: sentences }, () => loremSentence(rng)).join(" ");
}

/** "Dolor Magna Group" — two capitalized lorem words and a generic suffix. */
export function loremOrgName(rng: Rng): string {
  const suffix = rng.pick(["LLC", "Group", "Services", "Partners", "Inc"]);
  return `${cap(rng.pick(LOREM))} ${cap(rng.pick(LOREM))} ${suffix}`;
}

export function loremPersonName(rng: Rng): string {
  return `${cap(rng.pick(LOREM))} ${cap(rng.pick(LOREM))}`;
}
