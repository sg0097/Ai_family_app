import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { dayFrom, timeFrom } from '../src/conversation/asks.js';
import { normalize, parseWithRules } from '../src/conversation/rules.js';

// Sunday 13 December 2026, 10:00 in India.
const now = DateTime.fromISO('2026-12-13T10:00', { zone: 'Asia/Kolkata' });
const medicines = [
  { id: 'm1', name: 'Telma 40', aliases: ['BP ki dawa'] },
  { id: 'm2', name: 'Metformin 500', aliases: ['sugar ki dawa'] },
];
const read = (text: string, pending: Parameters<typeof parseWithRules>[1] = []) => parseWithRules(text, pending, { medicines, now }).findings;
const kinds = (text: string, pending: Parameters<typeof parseWithRules>[1] = []) => read(text, pending).map((f) => f.kind);

describe('medicine running out', () => {
  it('is a to-do, never a "done"', () => {
    expect(read('dawa khatam ho gayi', ['MEDICINE'])).toEqual([{ kind: 'need', need: 'MEDICINE', state: 'out' }]);
    expect(read('दवा खत्म हो गई', ['MEDICINE'])).toEqual([{ kind: 'need', need: 'MEDICINE', state: 'out' }]);
    expect(read('My medicines are finished')).toEqual([{ kind: 'need', need: 'MEDICINE', state: 'out' }]);
  });
  it('knows which medicine, by name or by the reminder it is in', () => {
    expect(read('Telma khatam ho gayi beta')).toEqual([{ kind: 'need', need: 'MEDICINE', state: 'out', medicineId: 'm1', label: 'Telma 40', named: true }]);
    expect(read('BP ki dawa khatam hone wali hai')).toEqual([{ kind: 'need', need: 'MEDICINE', state: 'low', medicineId: 'm1', label: 'Telma 40', named: false }]);
    expect(read('sugar wali goli bas 3 din ki bachi hai')).toEqual([{ kind: 'need', need: 'MEDICINE', state: 'low', medicineId: 'm2', label: 'Metformin 500', named: false }]);
    expect(read('Metformin ki 2 goli bachi hai')[0]).toMatchObject({ need: 'MEDICINE', state: 'low', medicineId: 'm2' });
  });
  it('keeps the other half of the message', () => {
    expect(read('dawa le li aur doodh khatam ho gaya', ['MEDICINE'])).toEqual([
      { kind: 'confirm', done: true, routine: 'MEDICINE' },
      { kind: 'need', need: 'BUY', label: 'Milk', item: 'doodh' },
    ]);
    expect(read('BP 140/90 hai, aur dawa khatam')).toEqual([
      { kind: 'bp', systolic: 140, diastolic: 90 },
      { kind: 'need', need: 'MEDICINE', state: 'out' },
    ]);
  });
  it('leaves plain answers alone', () => {
    expect(read('dawa le li', ['MEDICINE'])).toEqual([{ kind: 'confirm', done: true, routine: 'MEDICINE' }]);
    expect(read('haan le li', ['MEDICINE'])).toEqual([{ kind: 'confirm', done: true, likely: 'MEDICINE' }]);
  });
});

describe('things to buy, fix or pay', () => {
  it.each([
    ['gas cylinder khatam ho gaya hai', { need: 'BUY', label: 'Gas cylinder', item: 'gas cylinder' }],
    ['doodh mangwa do', { need: 'BUY', label: 'Milk', item: 'doodh' }],
    ['naye kapde chahiye', { need: 'BUY', label: 'Clothes', item: 'kapde' }],
    ['mujhe kuch saaman chahiye', { need: 'BUY', label: 'Groceries', item: 'saaman' }],
    ['ek cheez mangwa dena', { need: 'BUY' }],
    ['beta chashma toot gaya', { need: 'FIX', label: 'Glasses', item: 'chashma' }],
    ['TV kharab ho gaya', { need: 'FIX', label: 'TV', item: 'tv' }],
    ['BP machine kaam nahi kar rahi', { need: 'FIX', label: 'BP machine', item: 'bp machine' }],
    ['phone ka recharge khatam ho gaya', { need: 'BILL', label: 'Phone recharge', item: 'recharge' }],
    ['bijli ka bill aaya hai', { need: 'BILL', label: 'Electricity bill', item: 'bijli ka bill' }],
  ])('%s', (text, want) => {
    const [f, ...rest] = read(text, ['MEDICINE']);
    expect(f).toEqual({ kind: 'need', ...want });
    expect(rest).toEqual([]); // and never "ho gaya" = done
  });
  it.each(['kuch nahi chahiye', 'tabiyat kharab hai', 'pet kharab hai', 'doctor ko dikhana chahiye'])('not a to-do: %s', (text) => {
    expect(read(text).filter((f) => f.kind === 'need')).toEqual([]);
  });
  it('"madad chahiye" in a sentence asks for a call', () => {
    expect(read('mujhe madad chahiye beta')).toEqual([{ kind: 'call', help: true }]);
  });
});

describe("doctor's visits", () => {
  it('turns "kal 11 baje" into a date and time', () => {
    expect(read('kal 11 baje doctor ke paas jaana hai')).toEqual([{ kind: 'doctor', past: false, date: '2026-12-14', time: '11:00' }]);
    expect(read('Shukravar ko saade 10 baje checkup hai')).toEqual([{ kind: 'doctor', past: false, date: '2026-12-18', time: '10:30' }]);
    expect(read('15 tarikh ko aankh wale doctor ka appointment hai')).toEqual([{ kind: 'doctor', past: false, date: '2026-12-15' }]);
    expect(read('Dr. Mehta ke paas jaana hai')).toEqual([{ kind: 'doctor', past: false }]);
  });
  it('knows a visit that already happened', () => {
    expect(read('doctor ke paas gayi thi')).toEqual([{ kind: 'doctor', past: true }]);
    expect(read('report aa gayi')).toEqual([{ kind: 'doctor', past: true, report: true }]);
    expect(read('checkup ho gaya', ['MEDICINE'])).toEqual([{ kind: 'doctor', past: true }]);
  });
  it('asks are questions when they are', () => {
    expect(read('doctor kab hai?')).toEqual([{ kind: 'question', about: 'doctor' }]);
  });
  it('dates and times', () => {
    const c = (s: string) => normalize(s);
    expect(dayFrom(c('parso'), now)?.toISODate()).toBe('2026-12-15');
    expect(dayFrom(c('somvar'), now)?.toISODate()).toBe('2026-12-14');
    expect(dayFrom(c('sunday ko'), now)?.toISODate()).toBe('2026-12-20');
    expect(dayFrom(c('5 jan'), now)?.toISODate()).toBe('2027-01-05');
    expect(dayFrom(c('2 tarikh'), now)?.toISODate()).toBe('2027-01-02');
    expect(timeFrom(c('4:30 pm'))).toEqual({ hour: 16, minute: 30 });
    expect(timeFrom(c('shaam 6 baje'))).toEqual({ hour: 18, minute: 0 });
    expect(timeFrom(c('4 baje'))).toEqual({ hour: 16, minute: 0 });
    expect(timeFrom(c('paune 9 baje'))).toEqual({ hour: 8, minute: 45 });
    expect(timeFrom(c('dedh baje'))).toEqual({ hour: 13, minute: 30 });
  });
});

describe('call me, come home, missing you', () => {
  it.each(['beta call karna', 'free ho to phone karna', 'baat karni hai', 'tumne kal call nahi kiya', 'please call me', 'बात करनी है'])('call: %s', (text) => {
    expect(read(text)).toEqual([{ kind: 'call' }]);
  });
  it('not a call', () => {
    expect(kinds('call mat karna abhi')).not.toContain('call');
    expect(kinds('maine phone kiya tha')).not.toContain('call');
  });
  it.each(['kab aaoge beta?', 'ghar kab aa rahe ho', 'When are you coming home?', 'कब आओगे'])('visit: %s', (text) => {
    expect(read(text)).toEqual([{ kind: 'visit' }]);
  });
  it('missing and lonely', () => {
    expect(read('bahut yaad aa rahi hai')).toEqual([{ kind: 'missing', how: 'miss' }]);
    expect(read('akela lag raha hai')).toEqual([{ kind: 'missing', how: 'lonely' }]);
    expect(read('मन नहीं लग रहा')).toEqual([{ kind: 'missing', how: 'lonely' }]);
    expect(kinds('main akeli walk pe gayi thi')).not.toContain('missing');
  });
});

describe('remind me later', () => {
  it.each([
    ['1 ghante baad yaad dilana', 60],
    ['aadhe ghante baad', 30],
    ['baad mein le lungi', 60],
    ['10 min mein le leti hoon', 10],
    ['shaam ko yaad dilana', 360],
    ['remind me later', 60],
  ])('%s', (text, minutes) => {
    expect(read(text, ['MEDICINE']).find((f) => f.kind === 'snooze')).toEqual({ kind: 'snooze', minutes });
  });
  it('keeps "abhi nahi" as the answer', () => {
    expect(read('abhi nahi, baad mein', ['MEDICINE'])).toEqual([{ kind: 'confirm', done: false }, { kind: 'snooze', minutes: 60 }]);
  });
  it('"thodi der pehle" is earlier, not later', () => {
    expect(kinds('thodi der pehle le li', ['MEDICINE'])).toEqual(['confirm']);
  });
});

describe('questions the schedule answers', () => {
  it.each([
    ['aaj kaunsi dawa leni hai?', 'medicine'],
    ['meri dawai kab hai', 'medicine'],
    ['aaj ke reminders kya hain', 'today'],
    ['आज कौन सी दवा है?', 'medicine'],
  ])('%s', (text, about) => {
    expect(read(text)).toEqual([{ kind: 'question', about }]);
  });
  it('"kya maine dawa le li?" is a question, not a yes', () => {
    expect(read('kya maine dawa le li?', ['MEDICINE'])).toEqual([{ kind: 'question', about: 'medicine' }]);
  });
});

describe('greetings', () => {
  it('a hello on its own', () => {
    expect(read('Good morning beta')).toEqual([{ kind: 'greeting', type: 'morning', words: 'good morning' }]);
    expect(read('Radhe Radhe 🙏')).toEqual([{ kind: 'greeting', type: 'hello', words: 'radhe radhe' }]);
    expect(read('thank you beta')).toEqual([{ kind: 'greeting', type: 'thanks', words: 'thank you' }]);
    expect(read('jeete raho')).toEqual([{ kind: 'greeting', type: 'blessing', words: 'jeete raho' }]);
  });
  it('"Namaste ji" is not a yes', () => {
    expect(read('Namaste ji', ['MEDICINE'])).toEqual([{ kind: 'greeting', type: 'hello', words: 'namaste' }]);
  });
  it('with something else', () => {
    expect(read('Good morning, BP 130/80')).toEqual([{ kind: 'bp', systolic: 130, diastolic: 80 }, { kind: 'greeting', type: 'morning', words: 'good morning' }]);
    expect(read('hi 5 glass paani')).toEqual([{ kind: 'water', glasses: 5 }, { kind: 'greeting', type: 'hello', words: 'hi' }]);
  });
});

describe('everyday messages stay as they were', () => {
  it.each([
    ['BP 138/85', ['bp']],
    ['sugar 110 fasting', ['sugar']],
    ['6 glass paani', ['water']],
    ['ghutne mein dard hai', ['symptom']],
    ['haan', ['confirm']],
    ['nahi bhool gayi', ['confirm']],
  ])('%s', (text, want) => {
    expect(kinds(text, ['MEDICINE'])).toEqual(want);
  });
});
