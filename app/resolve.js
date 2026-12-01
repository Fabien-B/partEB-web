// Which part to open for a song: the "Resolution order" of the functional spec.
// Pure functions, no DOM, so they can be tested on their own.
import { defaultVersion } from '../js/model.js';

/** Voices sort as numbers when they are numbers ("2" before "10"). '' (single part) comes first. */
export const voiceOrder = (a, b) => String(a).localeCompare(String(b), 'fr', { numeric: true });

/** Stable identity of a part inside a song. */
export const partKey = p => `${p.instrument}|${p.voice || ''}|${p.version}`;

/** Voices of one instrument in a song, in order. */
export function voicesOf(song, instrument) {
  return [...new Set(song.parts.filter(p => p.instrument === instrument).map(p => p.voice || ''))].sort(voiceOrder);
}

/** Among the versions of one instrument + voice: the preferred one, else the default (black & white), else any. */
export function pickVersion(m, parts, preferred) {
  return parts.find(p => p.version === preferred) || parts.find(p => p.version === defaultVersion(m)) || parts[0] || null;
}

/**
 * prefs: {instrument, voice: '' (first available) | 'ask' | a voice, version}
 * memory: what this device remembers for the song ({part: partKey} or {}).
 * Returns {part, from: 'memory'|'prefs', voices} or {ask: 'voice', voices} or {ask: 'instrument'}.
 */
export function resolvePart(m, song, prefs, memory = {}) {
  // 1. The part last played for this song on this device, if it still exists.
  if (memory.part) {
    const p = song.parts.find(x => partKey(x) === memory.part);
    if (p) return { part: p, from: 'memory', voices: voicesOf(song, p.instrument) };
  }
  const voices = voicesOf(song, prefs.instrument);
  // 4. No part at all for this instrument: the user chooses.
  if (!voices.length) return { ask: 'instrument' };
  let voice;
  if (prefs.voice === 'ask') {
    if (voices.length > 1) return { ask: 'voice', voices };
    voice = voices[0];
  } else {
    // 2. Preferred voice if this song has it, 3. else the 1st voice, then the 2nd...
    voice = voices.includes(prefs.voice) ? prefs.voice : voices[0];
  }
  // 5. Preferred version, colour falling back to black & white.
  const same = song.parts.filter(p => p.instrument === prefs.instrument && (p.voice || '') === voice);
  return { part: pickVersion(m, same, prefs.version), from: 'prefs', voices };
}
