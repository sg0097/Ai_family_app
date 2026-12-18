import { DateTime } from 'luxon';
import type { Finding } from './findings.js';

// What a parent asks for in their own words, found with fixed phrase lists (no AI), in Hinglish,
// Hindi and English: "dawa khatam ho gayi", "beta call karna", "kal 11 baje doctor ke paas jaana
// hai", "baad mein yaad dilana", "aaj kaunsi dawa hai?". Each becomes a to-do for the family or
// something the assistant handles itself. Nothing here interprets health; it only routes words.
//
// The message is read clause by clause ("dawa le li, aur doodh khatam ho gaya"), and a clause that
// holds an ask is kept away from the yes/no reading, so "doodh khatam ho gaya" never counts as
// "ho gaya" (done) for a reminder.

export interface AskContext {
  /** The parent's medicines, with the names of reminders that use them ("BP ki dawa"). */
  medicines?: { id: string; name: string; aliases?: string[] }[];
  /** Now, in the parent's timezone: turns "kal 11 baje" into a date. */
  now?: DateTime;
}

export interface AskResult {
  findings: Finding[];
  /** The rest of the message, normalised, for readings and yes/no. */
  rest: string;
}

type Table = [string, string[]][];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alt = (words: string[]) => words.map(escape).sort((a, b) => b.length - a.length).join('|');
/** Whole words and phrases only; works for Devanagari too, where \b doesn't. */
const phrase = (words: string[]) => new RegExp(`(?:^|\\s)(?:${alt(words)})(?=\\s|$)`, 'g');
const starts = (re: RegExp, c: string) => [...c.matchAll(re)].map((m) => m.index! + (m[0].startsWith(' ') ? 1 : 0));
const has = (re: RegExp, c: string) => starts(re, c).length > 0;
/** Two phrases within a few words of each other, either order. */
const near = (c: string, a: RegExp, b: RegExp, chars = 32) => {
  const as = starts(a, c);
  return starts(b, c).some((ib) => as.some((ia) => Math.abs(ia - ib) <= chars));
};
const lookup = (c: string, table: Table): { label: string; word: string } | undefined => {
  let best: { label: string; word: string; at: number } | undefined;
  for (const [label, words] of table) {
    for (const word of words) {
      const at = starts(phrase([word]), c)[0];
      // Prefer the longest name ("gas cylinder" over "gas"), then the earliest.
      if (at != null && (!best || word.length > best.word.length || (word.length === best.word.length && at < best.at))) best = { label, word, at };
    }
  }
  return best && { label: best.label, word: best.word };
};

// ── Medicine running out ──────────────────────────────────────────────

const MED = [
  'dawa', 'dawai', 'dawaai', 'dawayi', 'dawaiyan', 'dawaiya', 'dava', 'davai', 'davaai', 'dwa', 'dwai', 'goli', 'goliyan', 'goliya',
  'golian', 'tablet', 'tablets', 'medicine', 'medicines', 'meds', 'insulin', 'syrup', 'inhaler', 'capsule', 'capsules',
  'दवा', 'दवाई', 'दवाइयाँ', 'दवाइयां', 'दवाएं', 'दवाईयां', 'गोली', 'गोलियाँ', 'गोलियां', 'इंसुलिन',
];
const OUT = [
  'khatam', 'khtm', 'khatm', 'khatham', 'khatum', 'khalas', 'finish', 'finished', 'over', 'ran out', 'run out', 'out of',
  'nahi bachi', 'nhi bachi', 'nahin bachi', 'bachi nahi', 'bacha nahi', 'nahi bacha', 'nahi bache', 'bache nahi', 'nahi hai ghar mein',
  'खत्म', 'ख़त्म', 'खतम', 'नहीं बची', 'नही बची', 'बची नहीं',
];
const LOW = [
  'khatam hone wali', 'khatam hone vali', 'khatam hone waali', 'khatam hone wala', 'khatam hone vala', 'khatam hone ko', 'khatam hone',
  'thodi bachi', 'thodi si bachi', 'thodi hi bachi', 'kam bachi', 'kam bache', 'kam hai', 'kam ho gayi', 'kam ho gai', 'running low',
  'almost over', 'almost finished', 'about to finish', 'running out', 'low',
  'खत्म होने वाली', 'ख़त्म होने वाली', 'खत्म होने', 'थोड़ी बची', 'कम है', 'कम बची',
];
const COUNT_LEFT = /(?:^|\s)\d{1,2}\s(?:din|dino|days?|goli|goliyan|tablets?|pills?|दिन|गोली)(?:\s\S+){0,3}\s(?:ki|ka|ke)?\s?(?:bachi|bache|bacha|baaki|baki|left|remaining|बची|बाकी)(?=\s|$)/;
// Words in reminder and medicine names that don't say which medicine ("subah ki dawa").
const NAME_NOISE = new Set(['ki', 'ka', 'ke', 'wali', 'vali', 'waali', 'the', 'of', 'mg', 'ml', 'and', 'aur', 'tab', 'tablet', 'tablets', 'capsule', 'syrup', 'dawa', 'dawai', 'goli', 'medicine', 'daily', 'roz', 'dose', 'और', 'की', 'का', 'के', 'वाली', 'दवा', 'गोली']);

const nameTokens = (name: string) =>
  name.toLowerCase().split(/[^a-z0-9ऀ-ॿ]+/).filter((t) => t.length >= 2 && !NAME_NOISE.has(t) && !/^\d+$/.test(t));

function whichMedicine(c: string, medicines: AskContext['medicines'] = []) {
  const scored = medicines
    .map((m) => {
      const own = nameTokens(m.name);
      const tokens = [...new Set([...own, ...(m.aliases ?? []).flatMap(nameTokens)])];
      // Its own name counts more than the reminder it is in.
      return { m, score: tokens.filter((t) => has(phrase([t]), c)).reduce((s, t) => s + (own.includes(t) ? 2 : 1), 0), named: own.some((t) => has(phrase([t]), c)) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length || (scored[1] && scored[1].score === scored[0].score)) return undefined;
  return scored[0];
}

function medicineAsk(c: string, ctx: AskContext): Finding | null {
  const med = whichMedicine(c, ctx.medicines);
  const medRe = phrase([...MED, ...(med ? nameTokens(med.m.name) : [])]);
  if (!has(medRe, c)) return null;
  const low = near(c, medRe, phrase(LOW)) || COUNT_LEFT.test(c);
  if (!low && !near(c, medRe, phrase(OUT))) return null;
  return {
    kind: 'need',
    need: 'MEDICINE',
    state: low ? 'low' : 'out',
    ...(med && { medicineId: med.m.id, label: med.m.name, named: med.named }),
  };
}

// ── Things to buy, fix or pay ─────────────────────────────────────────

const THINGS: Table = [
  ['Milk', ['doodh', 'dudh', 'milk', 'दूध']],
  ['Atta', ['atta', 'aata', 'flour', 'आटा']],
  ['Rice', ['chawal', 'chaawal', 'rice', 'चावल']],
  ['Dal', ['daal', 'dal', 'दाल']],
  ['Vegetables', ['sabzi', 'sabji', 'subzi', 'vegetables', 'veggies', 'सब्जी', 'सब्ज़ी']],
  ['Fruit', ['phal', 'fal', 'fruits', 'fruit', 'फल']],
  ['Tea', ['chai patti', 'chaipatti', 'chai ki patti', 'tea', 'चाय पत्ती']],
  ['Cooking oil', ['tel', 'oil', 'तेल']],
  ['Ghee', ['ghee', 'घी']],
  ['Sugar (cheeni)', ['cheeni', 'chini', 'चीनी']],
  ['Salt', ['namak', 'salt', 'नमक']],
  ['Bread', ['bread', 'double roti', 'pav']],
  ['Eggs', ['ande', 'anda', 'eggs', 'अंडे']],
  ['Gas cylinder', ['gas cylinder', 'cylinder', 'silender', 'gas', 'गैस', 'सिलेंडर']],
  ['Drinking water', ['paani ki bottle', 'water can', 'paani ka can', 'paani ka dabba', 'bisleri']],
  ['Soap', ['sabun', 'soap', 'साबुन']],
  ['Toothpaste', ['toothpaste', 'manjan']],
  ['Batteries', ['cell', 'cells', 'battery', 'batteries', 'बैटरी']],
  ['Adult diapers', ['diaper', 'diapers']],
  ['Groceries', ['saaman', 'saman', 'rashan', 'ration', 'kirana', 'grocery', 'groceries', 'सामान', 'राशन']],
  ['Clothes', ['kapde', 'kapda', 'clothes', 'कपड़े']],
  ['Slippers', ['chappal', 'chappals', 'slippers', 'चप्पल']],
];
const WANT = [
  'chahiye', 'chaiye', 'chahie', 'chaahiye', 'mangwa do', 'mangwa dena', 'mangwa dijiye', 'mangwa lena', 'mangwana hai', 'mangwana', 'mangwado',
  'mangva do', 'mangvana', 'manga do', 'manga dena', 'mangao', 'le aana', 'le ana', 'le aao', 'le aaiye', 'la dena', 'la do', 'lana hai', 'laana hai',
  'order kar do', 'order karna hai', 'order kardo', 'order kar dena', 'bhijwa do', 'bhijwa dena', 'need', 'want', 'buy', 'get me',
  'चाहिए', 'मंगवा दो', 'मंगवाना है', 'ले आना', 'ला देना', 'ला दो',
];
const NO_NEED = /(?:^|\s)(?:nahi|nahin|nhi|mat|na|no|don'?t|dont|नहीं|मत)\s(?:\S+\s){0,1}?(?:chahiye|chaiye|mangwana|mangwao|lana|laana|need|want|चाहिए|मंगवाना|लाना)|(?:^|\s)(?:kuch|koi|कुछ)\s(?:bhi\s)?(?:nahi|nahin|nhi|नहीं)/;

const FIXABLE: Table = [
  ['Phone', ['phone', 'mobile', 'fone', 'फोन', 'फ़ोन', 'मोबाइल']],
  ['TV', ['tv', 'television', 'टीवी']],
  ['Fridge', ['fridge', 'frij', 'फ्रिज']],
  ['Cooler', ['cooler', 'कूलर']],
  ['AC', ['ac']],
  ['Fan', ['pankha', 'fan', 'पंखा']],
  ['Geyser', ['geyser', 'gizer', 'गीजर']],
  ['Lights', ['light', 'lights', 'bulb', 'tubelight', 'लाइट']],
  ['Glasses', ['chashma', 'chasma', 'chashme', 'specs', 'glasses', 'spectacles', 'चश्मा']],
  ['Mixer', ['mixer', 'mixie', 'मिक्सी']],
  ['Washing machine', ['washing machine']],
  ['Inverter', ['inverter', 'इन्वर्टर']],
  ['Water tap', ['nal', 'tap', 'नल']],
  ['Water motor', ['motor', 'मोटर']],
  ['Wi-Fi', ['wifi', 'wi fi', 'internet', 'net', 'इंटरनेट']],
  ['TV remote', ['remote', 'रिमोट']],
  ['Hearing aid', ['hearing aid', 'hearing machine', 'sunne ki machine', 'kaan ki machine']],
  ['Watch', ['ghadi', 'watch', 'घड़ी']],
  ['BP machine', ['bp machine', 'bp wali machine', 'bp monitor', 'bp ki machine']],
  ['Sugar machine', ['sugar machine', 'glucometer', 'sugar wali machine', 'sugar ki machine']],
  ['Water purifier', ['ro', 'purifier', 'water purifier']],
];
const BROKEN = [
  'toot gaya', 'toot gayi', 'toot gai', 'tut gaya', 'tut gayi', 'tut gya', 'tut gyi', 'toota', 'tooti', 'tuta', 'tuti', 'toot',
  'kharab', 'kharaab', 'kharab ho gaya', 'kharab ho gayi', 'band ho gaya', 'band ho gayi', 'band pada', 'nahi chal raha', 'nahi chal rahi',
  'nhi chal raha', 'nhi chal rahi', 'chal nahi raha', 'chal nahi rahi', 'kaam nahi kar raha', 'kaam nahi kar rahi', 'nahi chalta',
  'nahi chalti', 'broken', 'broke', 'not working', 'stopped working', 'dead', 'leak', 'leaking', 'tapak raha',
  'टूट गया', 'टूट गई', 'खराब', 'ख़राब', 'बंद हो गया', 'नहीं चल रहा', 'नहीं चल रही', 'काम नहीं कर रहा',
];

const BILLS: Table = [
  ['Phone recharge', ['recharge', 'recharj', 'balance', 'रिचार्ज', 'बैलेंस']],
  ['Electricity bill', ['bijli ka bill', 'bijli bill', 'bijli', 'light ka bill', 'light bill', 'electricity bill', 'बिजली का बिल', 'बिजली']],
  ['Water bill', ['paani ka bill', 'pani ka bill', 'water bill']],
  ['Gas bill', ['gas ka bill', 'gas bill']],
  ['DTH recharge', ['dth', 'tata sky', 'dish tv', 'cable', 'tv ka recharge']],
  ['Wi-Fi bill', ['wifi ka bill', 'internet ka bill', 'broadband', 'wifi bill']],
  ['Rent', ['kiraya', 'rent', 'किराया']],
  ['Bank work', ['bank ka kaam', 'bank', 'pension', 'पेंशन', 'बैंक']],
  ['A bill', ['bill', 'बिल']],
];
const PAY = [
  'karna hai', 'karwa do', 'karwana hai', 'karvana hai', 'kar do', 'kara do', 'karwa dena', 'kar dena', 'bharna hai', 'bhar do', 'bharo',
  'bhar dena', 'jama karna', 'jama karna hai', 'jama karwana', 'pay', 'pay karna', 'pay kar do', 'due', 'khatam', 'khatm', 'khatam ho gaya',
  'khatam ho gayi', 'aaya hai', 'aa gaya', 'expire', 'expired', 'dena hai', 'nikalna hai', 'nikalni hai', 'nikalwana hai',
  'भरना है', 'भर दो', 'करवा दो', 'खत्म', 'आया है',
];

function thingAsk(c: string): Finding | null {
  // Bills and recharges first: "phone ka recharge khatam" is a recharge, not a broken phone.
  const bill = lookup(c, BILLS);
  if (bill && near(c, phrase([bill.word]), phrase(PAY), 40)) return { kind: 'need', need: 'BILL', label: bill.label, item: bill.word };

  const fix = lookup(c, FIXABLE);
  if (fix && near(c, phrase([fix.word]), phrase(BROKEN), 32)) return { kind: 'need', need: 'FIX', label: fix.label, item: fix.word };

  if (NO_NEED.test(c)) return null;
  const thing = lookup(c, THINGS);
  if (thing && (near(c, phrase([thing.word]), phrase(OUT), 32) || near(c, phrase([thing.word]), phrase(WANT), 40) || near(c, phrase([thing.word]), phrase(LOW), 32))) {
    return { kind: 'need', need: 'BUY', label: thing.label, item: thing.word };
  }
  const want = phrase(WANT.filter((w) => !['need', 'want', 'buy'].includes(w)));
  // "mujhe madad chahiye" inside a longer message: not the HELP alert, but they want someone now.
  if (near(c, phrase(['madad', 'help', 'sahayata', 'मदद']), phrase([...WANT, 'karo', 'kar do', 'kijiye', 'please', 'chahiye'])) || has(phrase(['help me', 'please help', 'need help']), c)) {
    return { kind: 'call', help: true };
  }
  // "mujhe kuch saaman chahiye", "ek cheez mangwa do": asked for something we can't name.
  if (has(want, c) && !has(phrase(DOCTOR), c) && !has(phrase(MED), c)) return { kind: 'need', need: 'BUY' };
  return null;
}

// ── Doctor's visits ───────────────────────────────────────────────────

const DOCTOR = [
  'doctor', 'docter', 'doctr', 'dactor', 'daktar', 'dr', 'doc', 'clinic', 'hospital', 'aspatal', 'haspatal', 'checkup', 'check up',
  'appointment', 'blood test', 'test', 'x ray', 'xray', 'scan', 'ultrasound', 'ecg', 'mri', 'dentist', 'daant wale', 'aankh wale',
  'report', 'reports', 'डॉक्टर', 'डाक्टर', 'अस्पताल', 'हॉस्पिटल', 'चेकअप', 'जांच', 'टेस्ट', 'रिपोर्ट',
];
const GOING = [
  'jaana hai', 'jana hai', 'jaana he', 'jana he', 'jaana', 'jana', 'jaungi', 'jaunga', 'jaenge', 'jayenge', 'jaayenge', 'jaa rahi', 'ja rahi',
  'ja raha', 'jaa raha', 'jaa rahe', 'ja rahe', 'dikhana hai', 'dikhana', 'dikhane', 'dikhaana', 'karwana hai', 'karvana hai', 'karana hai',
  'karwana', 'appointment hai', 'appointment', 'lena hai', 'lene', 'milna hai', 'going', 'have to go', 'need to go', 'will go', 'is on',
  'scheduled', 'booked', 'जाना है', 'जाऊंगी', 'जाऊँगी', 'दिखाना है', 'करवाना है',
];
const WENT = [
  'gayi thi', 'gai thi', 'gaya tha', 'gaye the', 'gyi thi', 'gya tha', 'gaye thi', 'dikhaya', 'dikha diya', 'dikha aayi', 'dikha ke aayi',
  'dikhake aayi', 'dikha aaye', 'ho aayi', 'ho aaye', 'ho aaya', 'hokar aayi', 'ho ke aayi', 'karwa liya', 'karwaya', 'karva liya',
  'ho gaya', 'ho gayi', 'ho gai', 'aa gayi', 'aa gaya', 'aa gai', 'went', 'visited', 'saw the doctor', 'came back',
  'गई थी', 'गया था', 'दिखाया', 'करवा लिया', 'हो गया', 'आ गई',
];

const WEEKDAYS: [number, string[]][] = [
  [1, ['monday', 'somvar', 'somwar', 'som', 'सोमवार']],
  [2, ['tuesday', 'mangalvar', 'mangalwar', 'mangal', 'मंगलवार']],
  [3, ['wednesday', 'budhvar', 'budhwar', 'budh', 'बुधवार']],
  [4, ['thursday', 'guruvar', 'guruwar', 'brihaspativar', 'veervar', 'virvar', 'गुरुवार', 'वीरवार']],
  [5, ['friday', 'shukravar', 'shukrawar', 'shukra', 'शुक्रवार']],
  [6, ['saturday', 'shanivar', 'shaniwar', 'shani', 'शनिवार']],
  [7, ['sunday', 'ravivar', 'raviwar', 'itvaar', 'itwar', 'itvar', 'रविवार', 'इतवार']],
];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "kal", "parso", "shukravar", "15 tarikh", "15 jan": a date on or after today, parent's time. */
export function dayFrom(c: string, now: DateTime): DateTime | undefined {
  if (has(phrase(['parso', 'parson', 'parsoon', 'day after tomorrow', 'परसों']), c)) return now.plus({ days: 2 }).startOf('day');
  if (has(phrase(['kal', 'kl', 'tomorrow', 'कल']), c)) return now.plus({ days: 1 }).startOf('day');
  if (has(phrase(['aaj', 'aj', 'today', 'abhi', 'आज']), c)) return now.startOf('day');
  for (const [n, words] of WEEKDAYS) {
    if (has(phrase(words), c)) return now.plus({ days: ((n - now.weekday + 7) % 7) || 7 }).startOf('day');
  }
  const monthDay = c.match(new RegExp(`(?:^|\\s)(\\d{1,2})(?:st|nd|rd|th)?\\s(${MONTHS.join('|')})[a-z]*(?=\\s|$)`)) ??
    c.match(new RegExp(`(?:^|\\s)(${MONTHS.join('|')})[a-z]*\\s(\\d{1,2})(?:st|nd|rd|th)?(?=\\s|$)`));
  if (monthDay) {
    const [d, m] = /^\d/.test(monthDay[1]) ? [Number(monthDay[1]), monthDay[2]] : [Number(monthDay[2]), monthDay[1]];
    let date = now.set({ month: MONTHS.indexOf(m.slice(0, 3)) + 1, day: d }).startOf('day');
    if (date.isValid && date < now.startOf('day')) date = date.plus({ years: 1 });
    return date.isValid && date.day === d ? date : undefined;
  }
  const tarikh = c.match(/(?:^|\s)(\d{1,2})\s?(?:tarikh|tareekh|tarik|tareek|date|तारीख)(?=\s|$)/);
  if (tarikh) {
    const d = Number(tarikh[1]);
    if (d < 1 || d > 31) return undefined;
    let date = now.set({ day: Math.min(d, now.daysInMonth!) }).startOf('day');
    if (date < now.startOf('day')) date = now.plus({ months: 1 }).set({ day: Math.min(d, now.plus({ months: 1 }).daysInMonth!) }).startOf('day');
    return date;
  }
  return undefined;
}

const HALF = new Map([['dedh', [1, 30]], ['dhai', [2, 30]], ['dhaai', [2, 30]]]);

/** "11 baje", "saade 10 baje", "4:30 pm", "shaam 6 baje": hour and minute, with a sensible AM/PM. */
export function timeFrom(c: string): { hour: number; minute: number } | undefined {
  const word = c.match(/(?:^|\s)(dedh|dhai|dhaai)\s(?:baje|bje|बजे)(?=\s|$)/);
  let hour: number;
  let minute = 0;
  let pm: boolean | undefined;
  if (word) {
    [hour, minute] = HALF.get(word[1])!;
  } else {
    const m = c.match(/(?:^|\s)(?:(saade|sade|sava|sawa|paune|pone)\s)?(\d{1,2})(?:[:.\s](\d{2}))?\s?(baje|bje|बजे|am|pm|a m|p m|o ?clock)(?=\s|$)/);
    if (!m) return undefined;
    hour = Number(m[2]);
    minute = m[3] ? Number(m[3]) : 0;
    if (m[1] === 'saade' || m[1] === 'sade') minute = 30;
    if (m[1] === 'sava' || m[1] === 'sawa') minute = 15;
    if (m[1] === 'paune' || m[1] === 'pone') [hour, minute] = [hour - 1 || 12, 45];
    if (m[4] === 'am' || m[4] === 'a m') pm = false;
    if (m[4] === 'pm' || m[4] === 'p m') pm = true;
  }
  if (hour < 0 || hour > 23 || minute > 59) return undefined;
  if (hour > 12) return { hour, minute };
  if (pm === undefined) {
    if (has(phrase(['subah', 'savere', 'sawere', 'morning', 'सुबह']), c)) pm = false;
    else if (has(phrase(['dopahar', 'dopehar', 'afternoon', 'shaam', 'sham', 'evening', 'raat', 'night', 'दोपहर', 'शाम', 'रात']), c)) pm = true;
    else pm = hour === 12 || hour <= 6; // clinics: "11 baje" is morning, "4 baje" afternoon
  }
  if (pm && hour < 12) hour += 12;
  if (!pm && hour === 12) hour = 0;
  return { hour, minute };
}

function doctorAsk(c: string, ctx: AskContext): Finding | null {
  const doc = phrase(DOCTOR);
  if (!has(doc, c)) return null;
  // "dr" alone is too short to trust without a sign it's about a visit.
  const went = near(c, doc, phrase(WENT), 40);
  const going = near(c, doc, phrase(GOING), 40);
  const now = ctx.now;
  const day = now ? dayFrom(c, now) : undefined;
  const report = has(phrase(['report', 'reports', 'test', 'blood test', 'रिपोर्ट', 'टेस्ट', 'जांच']), c) && !has(phrase(['doctor', 'docter', 'dr', 'daktar', 'clinic', 'hospital', 'डॉक्टर']), c);
  if (went && !going) return { kind: 'doctor', past: true, ...(report && { report }) };
  if (!going && !day) return null;
  const time = timeFrom(c);
  const at = day && time ? day.set(time) : undefined;
  return {
    kind: 'doctor',
    past: false,
    ...(day && { date: day.toISODate()! }),
    ...(time && { time: `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}` }),
    ...(at && now && at < now && { past: true }),
  };
}

// ── Call me, come home, missing you ───────────────────────────────────

const CALL_ME = new RegExp(
  [
    '(?:^|\\s)(?:call|phone|fone|kol|कॉल|फोन|फ़ोन)\\s(?:\\S+\\s){0,2}?(?:karna|karo|kar lena|kar dena|kariye|kijiye|kar do|kardo|karoge|karogi|karein|karen|krna|kro|करना|करो|कर लेना|कीजिए|करिए)(?=\\s|$)',
    '(?:^|\\s)(?:call|phone)\\s(?:me|karo|please|plz|pls)(?=\\s|$)',
    '(?:^|\\s)(?:please|plz|pls|can you|could you|give me a)\\s(?:call|phone|ring)(?=\\s|$)',
    '(?:^|\\s)(?:call|phone)\\s(?:\\S+\\s){0,2}?(?:nahi kiya|nahi aaya|nhi kiya|nahin kiya|not called|didn\'?t call)(?=\\s|$)',
    '(?:^|\\s)baat\\s(?:\\S+\\s){0,1}?(?:karni hai|karna hai|karo|kar lo|karna|karni thi|karna tha|karoge|karogi|krni h|kro)(?=\\s|$)',
    '(?:^|\\s)(?:बात करनी है|बात करो|बात कर लो|बात करना)(?=\\s|$)',
  ].join('|'),
);
const DONT_CALL = /(?:^|\s)(?:call|phone|fone|कॉल|फोन)\s(?:\S+\s){0,1}?(?:mat|matt|na|nahi karna|मत)(?=\s|$)/;

const VISIT = new RegExp(
  [
    '(?:^|\\s)kab\\s(?:\\S+\\s){0,2}?(?:aaoge|aaogi|aaoge|aoge|aogi|aa rahe|aa rahi|aa rhe|aa rhi|aana hai|aayega|aayegi|aaenge|aayenge|aa jaoge|aa jaogi|aaogey|milne)(?=\\s|$)',
    '(?:^|\\s)(?:ghar|milne)\\s(?:\\S+\\s){0,1}?kab(?=\\s|$)',
    '(?:^|\\s)when\\s(?:are|will)\\syou\\s(?:come|coming|visit|be home)',
    '(?:^|\\s)(?:come home|come and see me|come visit)',
    '(?:^|\\s)कब\\s(?:\\S+\\s){0,2}?(?:आओगे|आओगी|आ रहे|आ रही|आएगा|आएगी|आयेंगे)',
    '(?:^|\\s)घर\\sकब',
  ].join('|'),
);

const MISS = [
  'yaad aa rahi', 'yaad aa raha', 'yaad aa rhi', 'yaad aa rha', 'yaad aati', 'yaad aata', 'yaad aayi', 'yaad aai', 'yaad aa gayi',
  'yaad aa gai', 'miss you', 'miss kar rahi', 'miss kar raha', 'miss karti', 'miss karta', 'missing you', 'miss u', 'miss kar rhi',
  'याद आ रही', 'याद आती', 'याद आ रहा',
];
const LONELY = [
  'akela lag raha', 'akeli lag rahi', 'akela lagta', 'akela lagti', 'akeli lagti', 'akelapan', 'akela hoon', 'akeli hoon', 'akela hu',
  'akeli hu', 'bilkul akela', 'bilkul akeli', 'akela lag', 'akeli lag', 'tanha', 'mann nahi lag raha',
  'man nahi lag raha', 'mann nahi lagta', 'man nahi lagta', 'man nhi lag rha', 'mann nhi lag rha', 'dil nahi lag raha', 'bore ho rahi',
  'bore ho raha', 'lonely', 'feel alone', 'feeling alone', 'all alone',
  'अकेलापन', 'अकेला लग', 'अकेली लग', 'अकेली हूँ', 'अकेला हूँ', 'अकेली हूं', 'अकेला हूं', 'मन नहीं लग',
];

// ── Remind me later ───────────────────────────────────────────────────

const NUMBER_WORDS: Record<string, number> = { ek: 1, do: 2, teen: 3, char: 4, chaar: 4, one: 1, two: 2, three: 3, एक: 1, दो: 2, तीन: 3 };
const LATER = /(?:^|\s)(?:baad\s(?:mein|me|main|mai)|thodi\s(?:der|dair)\s(?:baad|bad|mein|me|main)|later|after some time|बाद में|थोड़ी देर)(?=\s|$)/;
const REMIND = /(?:^|\s)(?:yaad\s(?:dila|dilana|dilaana|dilaiye|dilao|dila dena|dilaa)|remind|bata dena|bhej dena|phir se puchna|phir puchna|याद\s(?:दिलाना|दिला))/;

/** "1 ghante baad yaad dilana", "baad mein le lungi", "shaam ko yaad dilana": minutes from now. */
function snoozeAsk(c: string, ctx: AskContext): Finding | null {
  const span = c.match(/(?:^|\s)(\d{1,3}|ek|do|teen|char|chaar|one|two|three|aadha|aadhe|half an?|एक|दो|तीन|आधा|आधे)\s?(min|mins|minute|minutes|mint|minat|ghanta|ghante|ghanton|hour|hours|hr|hrs|घंटे|घंटा|मिनट)\s?(?:baad|bad|me|mein|main|later|after|में|बाद)?(?=\s|$)/);
  const remind = REMIND.test(c);
  const later = LATER.test(c);
  if (span && (remind || later || /(?:baad|bad|later|after|mein|me|main|बाद|में)$/.test(span[0]))) {
    const n = /^\d/.test(span[1]) ? Number(span[1]) : span[1].startsWith('aadh') || span[1].startsWith('half') || span[1].startsWith('आध') ? 0.5 : NUMBER_WORDS[span[1]] ?? 1;
    const hours = /^(ghant|hour|hr|घंट)/.test(span[2]);
    const minutes = span[1].startsWith('aadh') || span[1].startsWith('half') || span[1].startsWith('आध') ? 30 : Math.round(n * (hours ? 60 : 1));
    return { kind: 'snooze', minutes: clampSnooze(minutes) };
  }
  // "shaam ko yaad dilana", "8 baje yaad dilana": a time later today.
  if (remind && ctx.now) {
    const time = timeFrom(c) ?? partOfDay(c);
    if (time) {
      const at = ctx.now.set({ ...time, second: 0, millisecond: 0 });
      const minutes = Math.round(at.diff(ctx.now, 'minutes').minutes);
      if (minutes >= 10) return { kind: 'snooze', minutes: clampSnooze(minutes) };
    }
  }
  if (later && (remind || has(phrase(['le lungi', 'le lunga', 'kar lungi', 'kar lunga', 'lungi', 'lunga', 'karungi', 'karunga', 'जाऊंगी', 'लूंगी', 'लूँगी', 'करूंगी']), c) || c.split(' ').length <= 4)) {
    return { kind: 'snooze', minutes: 60 };
  }
  return null;
}
const clampSnooze = (m: number) => Math.min(Math.max(m, 10), 6 * 60);
function partOfDay(c: string): { hour: number; minute: number } | undefined {
  if (has(phrase(['dopahar', 'dopehar', 'afternoon', 'दोपहर']), c)) return { hour: 13, minute: 0 };
  if (has(phrase(['shaam', 'sham', 'evening', 'शाम']), c)) return { hour: 18, minute: 0 };
  if (has(phrase(['raat', 'night', 'रात']), c)) return { hour: 21, minute: 0 };
  return undefined;
}

// ── Questions the assistant can answer from the family's own schedule ─

const QUESTION = [
  'kaunsi', 'kaun si', 'konsi', 'kon si', 'kaun kaun si', 'kaunsa', 'kaun sa', 'konsa', 'kya kya', 'kitne baje', 'kis time', 'kis samay',
  'kab', 'kya', 'kitni', 'which', 'what', 'when', 'did i', 'have i', 'kaun', 'कौन सी', 'कौनसी', 'कौन सा', 'क्या क्या', 'कितने बजे', 'कब', 'क्या',
];
const SCHEDULE = ['reminder', 'reminders', 'yaad', 'aaj ka', 'aaj kya', 'schedule', 'plan', 'routine', 'रिमाइंडर'];

function questionAsk(c: string, raw: string): Finding | null {
  const asked = has(phrase(QUESTION), c) || raw.includes('?');
  if (!asked) return null;
  if (has(phrase(MED), c)) return { kind: 'question', about: 'medicine' };
  if (has(phrase(DOCTOR.filter((d) => !['test', 'report', 'reports'].includes(d))), c)) return { kind: 'question', about: 'doctor' };
  if (has(phrase(SCHEDULE), c)) return { kind: 'question', about: 'today' };
  return null;
}

// ── Greetings, thanks and blessings ───────────────────────────────────

const GREETINGS: ['hello' | 'morning' | 'night' | 'thanks' | 'blessing', string[]][] = [
  ['morning', ['good morning', 'gud morning', 'good mrng', 'gd morning', 'gm', 'suprabhat', 'shubh prabhat', 'सुप्रभात', 'शुभ प्रभात']],
  ['night', ['good night', 'gud night', 'gd night', 'gn', 'shubh ratri', 'shubh raatri', 'शुभ रात्रि']],
  ['hello', [
    'namaste', 'namaskar', 'namskar', 'pranam', 'parnam', 'ram ram', 'radhe radhe', 'radhey radhey', 'jai shri krishna', 'jai shree krishna',
    'jai shri ram', 'jai shree ram', 'jai siya ram', 'sat sri akal', 'sat shri akal', 'salaam', 'hello', 'helo', 'hi', 'hii', 'hiii', 'hey',
    'नमस्ते', 'नमस्कार', 'प्रणाम', 'राम राम', 'राधे राधे', 'जय श्री कृष्ण', 'जय श्री राम',
  ]],
  ['thanks', ['thank you', 'thanks', 'thank u', 'thanku', 'thankyou', 'thnx', 'thx', 'shukriya', 'dhanyavaad', 'dhanyawad', 'dhanyavad', 'धन्यवाद', 'शुक्रिया']],
  ['blessing', [
    'jeete raho', 'jeeti raho', 'jeete rho', 'jite raho', 'khush raho', 'khush rho', 'khush rahiye', 'sada khush raho', 'god bless', 'bless you',
    'love you', 'luv u', 'love u', 'bhagwan bhala kare', 'ashirwad', 'aashirwad', 'जीते रहो', 'खुश रहो', 'आशीर्वाद',
  ]],
];
const AFTER_GREETING = ['ji', 'jee', 'beta', 'bete', 'beti', 'bachche', 'sab ko', 'sabko', 'aapko', 'tumhe', 'mummy', 'papa', 'maa', 'जी', 'बेटा'];

function greeting(c: string): { finding: Finding; span: RegExp } | null {
  for (const [type, words] of GREETINGS) {
    const re = phrase(words);
    const at = starts(re, c)[0];
    // A hello only counts at the start ("hi" also means "only"); thanks and blessings anywhere.
    if (at == null || ((type === 'hello' || type === 'morning' || type === 'night') && at > 0)) continue;
    const words_ = c.slice(at).match(new RegExp(`^(?:${alt(words)})`))![0];
    return {
      finding: { kind: 'greeting', type, words: words_ },
      span: new RegExp(`(?:^|\\s)(?:${alt(words)})(?:\\s(?:${alt(AFTER_GREETING)}))*(?=\\s|$)`, 'g'),
    };
  }
  return null;
}

// ── Putting it together ───────────────────────────────────────────────

const CONJUNCTION = /\s(?:aur|lekin|magar|but|and|also|और|लेकिन|मगर|पर)\s|(?<!\d)\spar\s(?!\d)/;

export function findAsks(raw: string, normalize: (s: string) => string, ctx: AskContext = {}): AskResult {
  const findings: Finding[] = [];
  const kept: string[] = [];
  const rawClauses = raw.split(/[,;!?।\n]+/);
  for (const rawClause of rawClauses) {
    for (const piece of normalize(rawClause).split(CONJUNCTION)) {
      let c = piece.trim();
      if (!c) continue;
      const hello = greeting(c);
      if (hello) {
        if (!findings.some((f) => f.kind === 'greeting')) findings.push(hello.finding);
        c = c.replace(hello.span, ' ').trim();
        if (!c) continue;
      }
      const found =
        medicineAsk(c, ctx) ??
        thingAsk(c) ??
        (VISIT.test(c) ? ({ kind: 'visit' } as const) : null) ??
        (CALL_ME.test(c) && !DONT_CALL.test(c) ? ({ kind: 'call' } as const) : null) ??
        (has(phrase(MISS), c) ? ({ kind: 'missing', how: 'miss' } as const) : has(phrase(LONELY), c) ? ({ kind: 'missing', how: 'lonely' } as const) : null) ??
        questionAsk(c, rawClause) ??
        doctorAsk(c, ctx) ??
        snoozeAsk(c, ctx);
      if (!found) {
        kept.push(c);
        continue;
      }
      // One of each: "call karna, call karna beta" is one ask.
      if (!findings.some((f) => sameAsk(f, found))) findings.push(found);
      // "abhi nahi, baad mein" keeps its "abhi nahi"; other asks keep their words to themselves.
      if (found.kind === 'snooze') kept.push(c.replace(LATER, ' ').replace(REMIND, ' '));
    }
  }
  return { findings, rest: kept.join(' ').replace(/\s+/g, ' ').trim() };
}

function sameAsk(a: Finding, b: Finding): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'need' && b.kind === 'need') return a.need === b.need && (a.medicineId ?? a.label) === (b.medicineId ?? b.label);
  return true;
}

/** Kinds this file finds; the rest come from readings and yes/no. */
export const ASK_KINDS = new Set<Finding['kind']>(['need', 'doctor', 'call', 'visit', 'missing', 'snooze', 'question', 'greeting']);
export const isAsk = (f: Finding) => ASK_KINDS.has(f.kind);
