import { isRecord } from '../json.ts';

export const HOUR_MS = 3_600_000;

/** How far a step's six-hour period reaches. */
const SIX_HOURS_MS = 6 * HOUR_MS;

/** MET Norway tells day from night in a sky's symbol by a suffix, of no use to the model. */
const DAY_PART_SUFFIX = /_(day|night|polartwilight)$/;

/** The time of day that the sky of a day is read at, in minutes from midnight: the morning. */
const SKY_MINUTES = 6 * 60;

/** The time of day that the sky of a day is read at, when no step gives it over twelve hours. */
const MIDDAY_MINUTES = 12 * 60;

/** What the forecast says of the hour or the hours that follow a step. */
interface Period {
  /** The sky, as MET Norway's symbol without its day or night suffix. */
  readonly sky: string | null;
  /** The rain, in millimetres. */
  readonly rain: number | null;
}

interface SixHourPeriod extends Period {
  readonly min: number | null;
  readonly max: number | null;
}

/** One step of MET Norway's timeseries: the weather at a time, and what follows over the hours. */
export interface ForecastStep {
  /** When it is, in milliseconds since the epoch. */
  readonly time: number;
  /** The air temperature then, in degrees Celsius. */
  readonly temperature: number | null;
  /** The next hour, which MET Norway gives for the steps of its first days only. */
  readonly hour: Period | null;
  /** The next six hours, which it gives for the steps that are hours apart and for the rest. */
  readonly sixHours: SixHourPeriod | null;
  /** The sky over the next twelve hours. */
  readonly twelveHoursSky: string | null;
}

/** One day of the forecast, in the time zone of the place. */
export interface DayForecast {
  /** The date, as YYYY-MM-DD. */
  readonly date: string;
  readonly sky: string | null;
  /** In degrees Celsius. */
  readonly temperature_min: number | null;
  readonly temperature_max: number | null;
  /** The rain of the day, in millimetres. */
  readonly rain_mm: number | null;
}

export interface ForecastSummary {
  readonly current: { readonly temperature: number | null; readonly sky: string | null };
  readonly days: readonly DayForecast[];
}

export interface SummaryOptions {
  /** The time that the forecast is read at, in milliseconds since the epoch. */
  readonly now: number;
  /** The place's time zone, as an IANA id, which the days are cut in. */
  readonly timeZone: string;
  /** How many days to give, from the one of the current step. */
  readonly days: number;
}

/**
 * The steps of a Locationforecast answer, in time order, or null when it holds none. A step that
 * MET Norway gives in another shape is left out, and a value that it does not give is null.
 */
export function readSteps(body: unknown): readonly ForecastStep[] | null {
  if (!isRecord(body) || !isRecord(body.properties) || !Array.isArray(body.properties.timeseries)) {
    return null;
  }
  const items: readonly unknown[] = body.properties.timeseries;
  const steps = items.flatMap((item): ForecastStep[] => {
    const step = readStep(item);
    return step === null ? [] : [step];
  });
  steps.sort((a, b) => a.time - b.time);
  return steps.length === 0 ? null : steps;
}

function readStep(item: unknown): ForecastStep | null {
  if (!isRecord(item) || typeof item.time !== 'string' || !isRecord(item.data)) {
    return null;
  }
  const time = Date.parse(item.time);
  if (Number.isNaN(time)) {
    return null;
  }
  const { data } = item;
  const hour = readPeriod(data.next_1_hours);
  const six = readPeriod(data.next_6_hours);
  const sixDetails = readDetails(data.next_6_hours);
  return {
    time,
    temperature: readNumber(readDetails(data.instant).air_temperature),
    hour,
    sixHours:
      six === null
        ? null
        : {
            ...six,
            min: readNumber(sixDetails.air_temperature_min),
            max: readNumber(sixDetails.air_temperature_max),
          },
    twelveHoursSky: readSky(data.next_12_hours),
  };
}

function readPeriod(value: unknown): Period | null {
  return isRecord(value)
    ? { sky: readSky(value), rain: readNumber(readDetails(value).precipitation_amount) }
    : null;
}

/** The `details` of a piece of a step, or none. */
function readDetails(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) && isRecord(value.details) ? value.details : {};
}

function readSky(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.summary)) {
    return null;
  }
  const { symbol_code: symbol } = value.summary;
  return typeof symbol === 'string' && symbol !== '' ? symbol.replace(DAY_PART_SUFFIX, '') : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A step with the time of day that it falls at, in the place's time zone. */
interface LocalStep {
  readonly step: ForecastStep;
  /** The minutes since midnight in the place. */
  readonly minutes: number;
}

/** What the steps of one day, in the place's time zone, add up to. */
interface DayBuilder {
  readonly date: string;
  readonly steps: LocalStep[];
  readonly temperatures: number[];
  rain: number | null;
}

/**
 * The current conditions and the days of a forecast, as the model reads them. The current
 * conditions are those of the last step that is not after now, so that a forecast kept for hours
 * does not give the weather of its start. The days are cut where the place's days are, not at UTC
 * midnight, and start with the day of that step, which holds only the hours from now on: the
 * forecast says nothing of the hours that are over.
 *
 * Over a day, the lowest and highest temperatures are those of the steps and, past the first days,
 * those of their six-hour periods, which MET Norway gives for the steps that are six hours apart.
 * The rain adds up the hours of the first days, and the six-hour periods past them, each in the day
 * that its middle falls in. The sky is the one that MET Norway gives for the twelve hours that
 * follow the step nearest to six in the morning.
 */
export function summarizeForecast(
  steps: readonly ForecastStep[],
  options: SummaryOptions,
): ForecastSummary {
  const present = steps.findLast((step) => step.time <= options.now) ?? steps[0];
  if (present === undefined) {
    return { current: { temperature: null, sky: null }, days: [] };
  }
  const remaining = steps.filter((step) => step.time >= present.time);
  const clock = makeLocalClock(options.timeZone);
  const days = new Map<string, DayBuilder>();
  for (const step of remaining) {
    const { date, minutes } = clock(step.time);
    const day = days.get(date) ?? { date, steps: [], temperatures: [], rain: null };
    days.set(date, day);
    day.steps.push({ step, minutes });
    if (step.temperature !== null) {
      day.temperatures.push(step.temperature);
    }
  }
  for (const [index, step] of remaining.entries()) {
    const period = readStepPeriod(step, remaining[index + 1]?.time);
    if (period === null) {
      continue;
    }
    const middle = days.get(clock(step.time + period.length / 2).date);
    if (middle !== undefined) {
      middle.rain = addRain(middle.rain, period.rain);
      middle.temperatures.push(...period.temperatures);
    }
  }
  return {
    current: {
      temperature: present.temperature,
      sky: present.hour?.sky ?? present.sixHours?.sky ?? present.twelveHoursSky,
    },
    days: [...days.values()].slice(0, options.days).map(summarizeDay),
  };
}

/** The period that a step adds to the day, and how long it lasts, in milliseconds. */
interface StepPeriod {
  readonly length: number;
  readonly rain: number | null;
  /** The extremes that the period reaches, which its step's own temperature may not. */
  readonly temperatures: readonly number[];
}

/**
 * What a step adds beyond its own temperature: its hour, when MET Norway gives one, else its six
 * hours, unless the next step comes before they end, as its own period would then cover them.
 */
function readStepPeriod(step: ForecastStep, nextTime: number | undefined): StepPeriod | null {
  if (step.hour !== null) {
    return { length: HOUR_MS, rain: step.hour.rain, temperatures: [] };
  }
  const six = step.sixHours;
  if (six === null || (nextTime !== undefined && nextTime - step.time < SIX_HOURS_MS)) {
    return null;
  }
  return {
    length: SIX_HOURS_MS,
    rain: six.rain,
    temperatures: [six.min, six.max].filter((value) => value !== null),
  };
}

function addRain(total: number | null, rain: number | null): number | null {
  return rain === null ? total : (total ?? 0) + rain;
}

function summarizeDay(day: DayBuilder): DayForecast {
  const { temperatures } = day;
  return {
    date: day.date,
    sky: pickSky(day.steps),
    temperature_min: temperatures.length === 0 ? null : Math.min(...temperatures),
    temperature_max: temperatures.length === 0 ? null : Math.max(...temperatures),
    rain_mm: day.rain === null ? null : Math.round(day.rain * 10) / 10,
  };
}

/**
 * The sky of a day: that over the twelve hours after the step nearest to six in the morning, or
 * failing that, over the six hours after the step nearest to noon.
 */
function pickSky(steps: readonly LocalStep[]): string | null {
  return (
    pickNearest(steps, (step) => step.twelveHoursSky, SKY_MINUTES) ??
    pickNearest(steps, (step) => step.sixHours?.sky ?? null, MIDDAY_MINUTES)
  );
}

/**
 * The sky that the steps give, of the one whose time of day is the nearest to a time, the later one
 * when two are as near. A step that gives none is passed over.
 */
function pickNearest(
  steps: readonly LocalStep[],
  skyOf: (step: ForecastStep) => string | null,
  minutes: number,
): string | null {
  let best: { readonly sky: string; readonly distance: number } | null = null;
  for (const local of steps) {
    const sky = skyOf(local.step);
    const distance = Math.abs(local.minutes - minutes);
    if (sky !== null && (best === null || distance <= best.distance)) {
      best = { sky, distance };
    }
  }
  return best === null ? null : best.sky;
}

/** The date and the time of day, in a time zone, of a time in milliseconds since the epoch. */
function makeLocalClock(timeZone: string): (time: number) => { date: string; minutes: number } {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return (time) => {
    const parts = new Map(format.formatToParts(time).map(({ type, value }) => [type, value]));
    const part = (type: Intl.DateTimeFormatPartTypes): string => parts.get(type) ?? '';
    return {
      date: `${part('year')}-${part('month')}-${part('day')}`,
      minutes: Number(part('hour')) * 60 + Number(part('minute')),
    };
  };
}
