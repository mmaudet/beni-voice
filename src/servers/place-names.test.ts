import { describe, expect, it } from 'vitest';

import { isLatinName, normalizeName } from './place-names.ts';

describe('the name of a place, as it is compared', () => {
  it.each([
    ['Lyon', 'lyon'],
    ['LYON', 'lyon'],
    ['Saint-Étienne', 'saint etienne'],
    ['saint etienne', 'saint etienne'],
    ['Zürich', 'zurich'],
    ['Reykjavík', 'reykjavik'],
    ['Łódź', 'lodz'],
    ['København', 'kobenhavn'],
    ['Ærø', 'aero'],
    ['Straße', 'strasse'],
    ['Cœur', 'coeur'],
    ['İstanbul', 'istanbul'],
    ['Hawaiʻi', "hawai'i"],
    ["L'Aquila", "l'aquila"],
    ['L’Aquila', "l'aquila"],
    ['N’Djamena', "n'djamena"],
    ['Al ‘Ayn', "al 'ayn"],
    ['Al `Ayn', "al 'ayn"],
    ['St. Louis', 'st. louis'],
    ['Washington, D.C.', 'washington, d.c.'],
    ['  New   York ', 'new york'],
    ['Aix – en – Provence', 'aix en provence'],
  ])('is %s, which is compared as %s', (name, normalized) => {
    expect(normalizeName(name)).toBe(normalized);
  });

  it("keeps the apostrophe, so that Vénissieux's alternate name is not the name of Venice", () => {
    expect(normalizeName("Venis'e")).toBe("venis'e");
    expect(normalizeName("Venis'e")).not.toBe(normalizeName('Venise'));
  });

  it('keeps the letters that no accent explains, as the ASCII name of a place stands for them', () => {
    expect(normalizeName('Hafnarfjörður')).toBe('hafnarfjorður');
    expect(normalizeName('Diyarbakır')).toBe('diyarbakır');
  });

  it('is left in its own script, as the places of the list are found by Latin names', () => {
    expect(normalizeName('Москва')).toBe('москва');
  });

  it('is nothing when it holds nothing but hyphens and spaces', () => {
    expect(normalizeName(' - – ')).toBe('');
  });

  it('is the same when it is normalized again, as the list holds names already normalized', () => {
    for (const name of ['Saint-Étienne', 'Łódź', "L'Aquila", 'L’Aquila', 'Washington, D.C.']) {
      expect(normalizeName(normalizeName(name))).toBe(normalizeName(name));
    }
  });
});

describe('the script of the name of a place', () => {
  it.each(['Lyon', 'Saint-Étienne', 'Łódź', "Ehskal'des-Ehndzhordani", 'esukarudesu=engorudani'])(
    'is Latin for %s',
    (name) => {
      expect(isLatinName(name)).toBe(true);
    },
  );

  it.each(['Москва', '東京', 'القاهرة', 'Αθήνα', 'Lyon Москва'])(
    'is not Latin for %s, or not only',
    (name) => {
      expect(isLatinName(name)).toBe(false);
    },
  );
});
