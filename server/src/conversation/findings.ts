import type { RoutineType } from '@prisma/client';

/** A structured fact understood from a parent's message, before it is saved. */
export type Finding =
  /** `routine` when the reply names it ("dawa le li"); `likely` when only the verb hints at it ("le li"). */
  | { kind: 'confirm'; done: boolean; routine?: RoutineType; likely?: RoutineType; note?: string }
  | { kind: 'bp'; systolic: number; diastolic: number }
  | { kind: 'sugar'; value: number; context?: 'fasting' | 'after meal' }
  | { kind: 'water'; glasses: number }
  | { kind: 'weight'; kg: number }
  | { kind: 'wellbeing'; level: 'good' | 'okay' | 'low' }
  | { kind: 'symptom'; name: string; since?: string }
  // Asks, found by conversation/asks.ts. Each becomes a to-do for the family or is handled here.
  /** Something to arrange. `label` is for the family ("Gas cylinder"); `item` is the parent's own word ("gas"). */
  | { kind: 'need'; need: NeedKind; state?: 'out' | 'low'; medicineId?: string; label?: string; item?: string; named?: boolean }
  /** A doctor's visit: coming up (`date` and `time` if they said), or already happened. */
  | { kind: 'doctor'; past: boolean; date?: string; time?: string; report?: boolean }
  /** "Call karna": `help` when they asked for help in so many words. */
  | { kind: 'call'; help?: boolean }
  | { kind: 'visit' }
  | { kind: 'missing'; how: 'miss' | 'lonely' }
  /** "Baad mein yaad dilana": ask the open reminder again in this many minutes. */
  | { kind: 'snooze'; minutes: number }
  /** A question the family's own schedule answers. */
  | { kind: 'question'; about: 'medicine' | 'today' | 'doctor' }
  | { kind: 'greeting'; type: 'hello' | 'morning' | 'night' | 'thanks' | 'blessing'; words: string };

export type NeedKind = 'MEDICINE' | 'BUY' | 'FIX' | 'BILL';

export interface Understanding {
  findings: Finding[];
  /** False when rules may have missed something and a language model should take a look. */
  confident: boolean;
}

/**
 * Reject values a person could not have measured. This is input validation, not a medical judgement:
 * every plausible value is stored as reported.
 */
export function isPlausible(f: Finding): boolean {
  switch (f.kind) {
    case 'bp':
      return f.systolic >= 60 && f.systolic <= 260 && f.diastolic >= 30 && f.diastolic <= 160 && f.systolic > f.diastolic;
    case 'sugar':
      return f.value >= 20 && f.value <= 700;
    case 'water':
      return Number.isInteger(f.glasses) && f.glasses >= 0 && f.glasses <= 30;
    case 'weight':
      return f.kg >= 20 && f.kg <= 300;
    case 'symptom':
      return f.name.trim().length > 0 && f.name.length <= 60;
    case 'snooze':
      return f.minutes >= 10 && f.minutes <= 360;
    default:
      return true;
  }
}
