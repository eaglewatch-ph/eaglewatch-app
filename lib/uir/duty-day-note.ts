/**
 * The one sentence every UIR surface that counts "UIRs per day" uses to explain the duty-day rule (owner decision 2026-11-13;
 * the rule itself lives in SQL, v_uir_duty_day). Keep the 8 in step with NIGHT_SHIFT_CLOSE_HOUR (lib/uir/queue-filters.ts).
 */
export const DUTY_DAY_RULE_TEXT = 'Counted by duty day. Night shift: UIRs up to 8 AM count for the night before.'
