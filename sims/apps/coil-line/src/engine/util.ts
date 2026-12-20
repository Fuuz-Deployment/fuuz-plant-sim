/* util.ts — small shared helpers: OPC UA quality codes, time zones, ISO time. */

/* OPC UA StatusCodes the sim publishes. Values are the unsigned 32-bit codes; QuestDB stores the
   SIGNED 32-bit form (contracts/questdb.sql § CONVENTIONS), see signedQ(). */
export const Q = {
  Good: 0x00000000,
  Uncertain: 0x40000000,
  UncertainLastUsableValue: 0x40900000,
  BadNotConnected: 0x808A0000,
  BadOutOfRange: 0x803C0000
};
export const signedQ = (q: number): number => q | 0;
export const qualityName = (q: number): string => (q === 0 ? 'Good' : ((q >>> 30) === 1 ? 'Uncertain' : ((q >>> 31) ? 'Bad' : 'Good')));

export const SENSOR_FAULTS = ['COMMS', 'STALE', 'FLATLINE', 'DRIFT', 'SPIKE', 'COUNTER_RESET'];

export const iso = (ms: number): string => new Date(ms).toISOString();
export const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : (x > hi ? hi : x));

/* Local wall-clock parts for a time zone, cached per UTC hour (offsets only change on the hour). */
export class LocalTime {
  tz: string;
  fmt: Intl.DateTimeFormat;
  _hourKey: number;
  _offsetMs: number;
  _dow: number;
  _localDayStart = 0;
  constructor(timeZone?: string | null) {
    this.tz = timeZone || 'UTC';
    try { this.fmt = new Intl.DateTimeFormat('en-US', { timeZone: this.tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' }); }
    catch { this.tz = 'UTC'; this.fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' }); }
    this._hourKey = NaN;
    this._offsetMs = 0;
    this._dow = 0;
  }
  _refresh(ms: number): void {
    const key = Math.floor(ms / 3600000);
    if (key === this._hourKey) { return; }
    this._hourKey = key;
    const base = key * 3600000;
    const p: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
    for (const x of this.fmt.formatToParts(new Date(base))) { p[x.type] = x.value; }
    /* (formatToParts always has these parts) */
    const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
    this._offsetMs = asUtc - base;
    this._localDayStart = Math.floor((base + this._offsetMs) / 86400000) * 86400000;
  }
  /* milliseconds since local midnight */
  msOfDay(ms: number): number { this._refresh(ms); return ((ms + this._offsetMs) % 86400000 + 86400000) % 86400000; }
  hour(ms: number): number { return Math.floor(this.msOfDay(ms) / 3600000); }
  /* 0 = Sunday … 6 = Saturday, local */
  dayOfWeek(ms: number): number { this._refresh(ms); return new Date(ms + this._offsetMs).getUTCDay(); }
  offsetMs(ms: number): number { this._refresh(ms); return this._offsetMs; }
}

/* "06:00" → minutes after midnight */
export const hhmm = (s: string): number => { const [h, m] = s.split(':').map(Number); return h! * 60 + m!; };
