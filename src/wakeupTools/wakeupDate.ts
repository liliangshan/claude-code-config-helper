/** @file Date arithmetic for wakeups; Date's representable range is independent of Node's per-timer limit. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** Convert positive relative seconds to an absolute representable deadline without invoking toISOString on NaN. */
export function nextWakeupDate(base: number, seconds: number): number {
    const ms = base + seconds * 1000;
    if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(ms) || ms > MAX_DATE_MS || Math.trunc(ms) <= base) {
        throw new Error('Wakeup date outside the representable future range.');
    }
    return Math.trunc(ms);
}

/** Check the first and final planned deadline; the scheduler still segments each individual timer. */
export function validateWakeupDates(input: {at?:string; delaySeconds?:number; repeatCount?:number; intervalSeconds?:number}, now: number): number {
    const first = input.at !== undefined ? Date.parse(input.at) : nextWakeupDate(now, input.delaySeconds ?? NaN);
    if (!Number.isFinite(first) || first <= now) throw new Error('Wakeup date must be a representable time in the future.');
    if (input.repeatCount !== undefined && (!Number.isSafeInteger(input.repeatCount) || input.repeatCount < 1)) throw new Error('Invalid wakeup repeatCount range.');
    if ((input.repeatCount ?? 1) > 1 && input.intervalSeconds !== undefined) {
        nextWakeupDate(first, input.intervalSeconds);
        nextWakeupDate(first, input.intervalSeconds * (input.repeatCount! - 1));
    }
    return first;
}
