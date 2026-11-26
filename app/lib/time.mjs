// 时间与顺序：对外同时给出 UTC 与站点当地时间；业务顺序只认全局单调序号，
// 不依赖各时区墙上时钟的字符串比较。
export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const OFFSET_RE = /(Z|[+-]\d{2}:\d{2})$/;

// 输入可以是带偏移的完整时间，或带时区的当地公布时间（{local, timezone}）。
export function parseEventTime(input, field = 'at') {
  if (input == null) {
    const now = new Date();
    return { at: now.toISOString(), timezone: 'UTC', local: utcToZoned(now, 'UTC'), source: 'server-clock' };
  }
  if (typeof input === 'string') {
    if (!OFFSET_RE.test(input)) {
      throw new AppError(400, 'BAD_TIME', `${field} 必须带时区偏移，例如 2026-12-02T01:00:00Z`);
    }
    const at = new Date(input);
    if (Number.isNaN(at.getTime())) throw new AppError(400, 'BAD_TIME', `${field} 无法解析`);
    return { at: at.toISOString(), timezone: 'UTC', local: utcToZoned(at, 'UTC'), source: 'instant' };
  }
  if (typeof input === 'object' && typeof input.local === 'string' && typeof input.timezone === 'string') {
    const tz = input.timezone;
    if (!isValidZone(tz)) throw new AppError(400, 'BAD_TIMEZONE', `未知时区：${tz}`);
    const at = zonedToUtc(input.local, tz);
    return { at: at.toISOString(), timezone: tz, local: input.local, source: 'local-timetable' };
  }
  throw new AppError(400, 'BAD_TIME', `${field} 需为带偏移字符串或 {local,timezone}`);
}

export function isValidZone(timezone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// 当地时间 -> UTC 瞬时；通过同一天内的偏移差反推，避免引入第三方依赖。
export function zonedToUtc(local, timezone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!m) throw new AppError(400, 'BAD_TIME', `当地时间格式不符：${local}`);
  const [, y, mo, d, h, mi, s] = m;
  const utcGuess = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0));
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(utcGuess));
  const get = type => Number(parts.find(p => p.type === type).value);
  const wallAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return new Date(utcGuess - (wallAsUtc - utcGuess));
}

export function utcToZoned(instant, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(instant);
  const get = type => parts.find(p => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour') === '24' ? '00' : get('hour')}:${get('minute')}:${get('second')}`;
}

export function describeInstant(iso, timezone) {
  const instant = new Date(iso);
  return {
    utc: iso,
    timezone,
    local: utcToZoned(instant, timezone),
    offsetMinutes: zoneOffsetMinutes(instant, timezone)
  };
}

export function zoneOffsetMinutes(instant, timezone) {
  const utc = new Date(instant.toLocaleString('en-US', { timeZone: 'UTC' }));
  const there = new Date(instant.toLocaleString('en-US', { timeZone: timezone }));
  return Math.round((there - utc) / 60000);
}
