const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_KEYWORDS } = require('../kol-agent');
const { KEYWORD_PRESETS } = require('../offerwall-fit');
const { REGION_LANGUAGE } = require('../youtube-discovery');

// Each market's keywords must include the local script, not only English /
// Roman script: many creators title their videos in Urdu, Hindi or Bengali.
const SCRIPT = {
  PK: /[؀-ۿ]/, // Arabic block (Urdu)
  IN: /[ऀ-ॿ]/, // Devanagari (Hindi)
  BD: /[ঀ-৿]/, // Bengali
};

for (const [name, lists] of [['agent defaults', DEFAULT_KEYWORDS], ['discovery presets', KEYWORD_PRESETS]]) {
  test(`${name}: every market mixes local script and Roman script`, () => {
    for (const m of ['PK', 'IN', 'BD']) {
      const kw = lists[m];
      assert.ok(kw.length >= 4 && kw.length <= 8, `${m}: ${kw.length} keywords`);
      assert.ok(kw.filter(k => SCRIPT[m].test(k)).length >= 2, `${m}: local script`);
      assert.ok(kw.some(k => /^[\x20-\x7E]+$/.test(k)), `${m}: Roman script`);
      // A keyword in another market's script would search the wrong audience.
      for (const other of Object.keys(SCRIPT).filter(o => o !== m)) {
        assert.ok(!kw.some(k => SCRIPT[other].test(k)), `${m} has ${other} script`);
      }
      // Discovery splits its keyword box on commas.
      assert.ok(!kw.some(k => k.includes(',')), `${m}: comma in a keyword`);
    }
  });
}

test('YouTube search prefers each market\'s language', () => {
  assert.deepEqual(REGION_LANGUAGE, { PK: 'ur', IN: 'hi', BD: 'bn' });
});
