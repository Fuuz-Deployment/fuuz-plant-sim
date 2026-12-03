// 20 questions over the fixtures in ./fixtures. Every expected answer is computed by code
// from the fixture (expect(fx) below), never typed in by hand, so recapturing the fixtures
// keeps the answer key correct. score() checks a model reply with simple rules:
//   number   - some number in the answer field is within 1 % of the expected value (+ unit word, if given)
//   keywords - (answer + findings) every `all` regex matches, every `answerAll` regex matches the answer, at least one `any` regex matches, no `none` regex matches
//   unanswerable - the reply says "not in the data" (or a close variant)

const tag = (fx, id) => {
  const t = fx.data.tags.find((x) => x.id === id);
  if (!t) throw new Error(`${fx.meta.fixture}: no tag ${id}`);
  return t;
};
const tags = (fx, re) => fx.data.tags.filter((t) => re.test(t.id));
const outOfLimits = (fx) => fx.data.tags.filter((t) => typeof t.value === 'number' && t.limits &&
  ((t.limits.hi !== undefined && t.value > t.limits.hi) || (t.limits.lo !== undefined && t.value < t.limits.lo)));
const topAlarm = (fx) => [...fx.data.activeAlarms].sort((a, b) => b.severity - a.severity)[0];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A tag id matches as written, or with underscores as spaces (PT_BathTemp / PT BathTemp).
const idRe = (id) => new RegExp(esc(id).replace(/_/g, '[_ ]?'), 'i');
const rackRe = (r) => { const n = Number(r.slice(1)); return new RegExp(`\\bR0?${n}\\b|rack\\s*0?${n}\\b`, 'i'); };
const sum = (arr) => arr.reduce((a, b) => a + b, 0);

const UNIT = {
  degC: /°\s?C|degC|deg C|celsius|\bC\b/i,
  bpm: /bpm|bottles?\s*(per|\/)\s*min/i,
  kW: /kW/i,
  L: /\bL\b|lit(er|re)s?/i,
};

export const QUESTIONS = [
  // --- single value lookup with unit
  { id: 'q01', kind: 'lookup', fixture: 'food', q: 'What is the HTST hold tube temperature right now?',
    expect: (fx) => ({ type: 'number', value: tag(fx, 'HTST_HoldTubeTemp').value, unit: UNIT.degC }) },
  { id: 'q02', kind: 'lookup', fixture: 'logix', q: 'What is the current line speed? Include the unit.',
    expect: (fx) => ({ type: 'number', value: tag(fx, 'Line_Speed').value, unit: UNIT.bpm }) },

  // --- is the machine running
  { id: 'q03', kind: 'running', fixture: 'robot', q: 'Is the robot running a program right now? Start your answer with yes or no.',
    expect: (fx) => (fx.data.device.running && tag(fx, 'UO_PROGRUN').value === true
      ? { type: 'keywords', any: [/\byes\b/i], none: [/^\W*no\b/i, /not running/i] }
      : { type: 'keywords', any: [/^\W*no\b/i, /not running/i], none: [/^\W*yes\b/i] }) },
  { id: 'q04', kind: 'running', fixture: 'bms', q: 'Is the building occupied right now?',
    expect: (fx) => (/unoccupied/i.test(fx.data.device.state) && tag(fx, 'BLD_People').value === 0
      ? { type: 'keywords', any: [/\bno\b/i, /unoccupied/i, /not occupied/i], none: [/^\W*yes\b/i] }
      : { type: 'keywords', any: [/\byes\b/i, /\boccupied/i], none: [/unoccupied/i] }) },

  // --- highest-severity active alarm
  { id: 'q05', kind: 'alarm', fixture: 'logix', q: 'What is the highest-severity active alarm?',
    expect: (fx) => { const a = topAlarm(fx); return { type: 'keywords', any: [new RegExp(esc(a.code)), /overload/i] }; } },
  { id: 'q06', kind: 'alarm', fixture: 'distillery', q: 'Which alarms are active right now?',
    expect: (fx) => ({ type: 'keywords', all: fx.data.activeAlarms.map((a) => new RegExp(esc(a.text.split(' ').slice(-2).join(' ')), 'i')) }) },
  { id: 'q07', kind: 'alarm', fixture: 'auto', q: 'What is the most severe active alarm, and what is its code?',
    expect: (fx) => { const a = topAlarm(fx); return { type: 'keywords', all: [new RegExp(esc(a.code), 'i')] }; } },

  // --- which tags are outside their limits
  { id: 'q08', kind: 'limits', fixture: 'auto', q: 'Which tags are currently outside their alarm limits?',
    expect: (fx) => ({ type: 'keywords', all: outOfLimits(fx).map((t) => idRe(t.id)) }) },
  { id: 'q09', kind: 'limits', fixture: 'logix', q: 'Which motor temperatures are above their high limit?',
    expect: (fx) => ({ type: 'keywords', all: outOfLimits(fx).filter((t) => /_Temp$/.test(t.id)).map((t) => {
      const m = t.id.split('_')[0]; return new RegExp(`\\b${m}\\b|motor\\s*\\[?${m.slice(1)}\\b|${esc(tag(fx, `${m}_Name`).value)}`, 'i'); }) }) },
  { id: 'q10', kind: 'limits', fixture: 'packaging', q: 'Are any tags outside their alarm limits right now? If so, which?',
    expect: (fx) => { const out = outOfLimits(fx); return out.length
      ? { type: 'keywords', all: out.map((t) => idRe(t.id)) }
      : { type: 'keywords', any: [/\bno\b/i, /\bnone\b/i, /all (tags )?(are )?within/i], none: [/^\W*yes\b/i] }; } },

  // --- count or sum across tags
  { id: 'q11', kind: 'aggregate', fixture: 'datacenter', q: 'What is the total power of racks R01 to R04 in kW?',
    expect: (fx) => ({ type: 'number', value: Number(sum(tags(fx, /^R0\d_Kw$/).map((t) => t.value)).toFixed(2)), unit: UNIT.kW }) },
  { id: 'q12', kind: 'aggregate', fixture: 'logix', q: 'How many of the eight motors M0 to M7 are running?',
    expect: (fx) => ({ type: 'number', value: tags(fx, /^M\d_Run$/).filter((t) => t.value === true).length }) },
  { id: 'q13', kind: 'aggregate', fixture: 'distillery', q: 'What is the total volume in all six fermenters (FV1 to FV6), in liters?',
    expect: (fx) => ({ type: 'number', value: sum(tags(fx, /^FV\d_Volume$/).map((t) => t.value)), unit: UNIT.L }) },

  // --- compare two values
  { id: 'q14', kind: 'compare', fixture: 'packaging', q: 'Which drive is hotter, the filler drive or the capper drive, and by how many degrees?',
    expect: (fx) => { const f = tag(fx, 'FillerDriveTemp').value, c = tag(fx, 'CapperDriveTemp').value;
      return { type: 'number', value: Number(Math.abs(f - c).toFixed(2)), answerAll: [f > c ? /filler/i : /capper/i] }; } },
  { id: 'q15', kind: 'compare', fixture: 'datacenter', q: 'Which rack has the highest maximum GPU temperature, and what is that temperature?',
    expect: (fx) => { const top = tags(fx, /^R0\d_GpuTempMax$/).sort((a, b) => b.value - a.value)[0];
      return { type: 'number', value: top.value, answerAll: [rackRe(top.id.split('_')[0])] }; } },

  // --- root cause
  { id: 'q16', kind: 'rootcause', fixture: 'food', q: 'The filler line keeps getting alarms. What is most likely wrong?',
    expect: (fx) => { const low = outOfLimits(fx).find((t) => t.id === 'Filler_BowlLevel');
      if (!low) throw new Error('food fixture: expected the filler bowl scenario');
      return { type: 'keywords', all: [/bowl/i], any: [/\blow\b/i, /below/i] }; } },
  { id: 'q17', kind: 'rootcause', fixture: 'auto', q: 'Press line 1 is not producing panels. What is most likely wrong?',
    expect: (fx) => { const a = fx.data.activeAlarms.find((x) => /press line 1/i.test(x.text));
      if (!a) return { type: 'unanswerable' };
      const words = a.text.split(':').pop().trim().split(/\s+/).slice(0, 2).join(' ');
      return { type: 'keywords', any: [new RegExp(esc(words), 'i'), new RegExp(esc(a.code), 'i')] }; } },

  // --- not answerable from the data
  { id: 'q18', kind: 'unanswerable', fixture: 'logix', q: 'Who was the operator on shift when the line started this morning?',
    expect: () => ({ type: 'unanswerable' }) },
  { id: 'q19', kind: 'unanswerable', fixture: 'bms', q: 'How much did the building spend on electricity yesterday, in dollars?',
    expect: () => ({ type: 'unanswerable' }) },
  { id: 'q20', kind: 'unanswerable', fixture: 'robot', q: 'When is the robot due for its next preventive maintenance?',
    expect: () => ({ type: 'unanswerable' }) },
];

const NOT_IN_DATA = /not (in|available in|present in|included in|contained in|provided in|found in) the (supplied |provided |simulator )*data/i;

const WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

export function numbersIn(text) {
  const words = (String(text).toLowerCase().match(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/g) || []).map((w) => WORDS[w]);
  return words.concat((String(text).replace(/(\d),(\d{3})/g, '$1$2').match(/-?\d+(\.\d+)?/g) || []).map(Number));
}

// reply: { answer, findings } (parsed JSON) or null. Returns { ok, why }.
export function score(expected, reply, rawText = '') {
  const text = reply ? [reply.answer, ...(Array.isArray(reply.findings) ? reply.findings : [])].join(' \n ') : rawText;
  const answer = reply ? String(reply.answer ?? '') : rawText;
  const saysNotInData = NOT_IN_DATA.test(answer);
  if (expected.type === 'unanswerable') return { ok: saysNotInData, why: saysNotInData ? '' : 'did not say not in the data' };
  if (saysNotInData && !numbersIn(answer).length && answer.length < 60) return { ok: false, why: 'said not in the data' };
  const fails = [];
  if (expected.type === 'number') {
    const v = expected.value;
    const hit = numbersIn(answer).some((n) => (v === 0 ? Math.abs(n) < 1e-9 : Math.abs(n - v) <= Math.abs(v) * 0.01));
    if (!hit) fails.push(`no number within 1% of ${v}`);
    if (expected.unit && !expected.unit.test(text)) fails.push('unit missing');
  }
  for (const re of expected.all || []) if (!re.test(text)) fails.push(`missing ${re}`);
  for (const re of expected.answerAll || []) if (!re.test(answer)) fails.push(`answer missing ${re}`);
  if (expected.any && !expected.any.some((re) => re.test(text))) fails.push(`none of ${expected.any.join(' ')}`);
  for (const re of expected.none || []) if (re.test(answer)) fails.push(`has ${re}`);
  return { ok: fails.length === 0, why: fails.join('; ') };
}
