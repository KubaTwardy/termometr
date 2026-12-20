// ============================================================================
// app.js - podgląd termometru z publicznego kanału ThingSpeak
//
// Strona tylko czyta kanał, więc nie potrzebuje żadnego klucza.
// Pola kanału: field1 = temperatura (średnia z godziny), field2 = restart
// (minuty przerwy, -1 = nieznane), field3 = sygnał GSM w dBm,
// status = przyczyna restartu, field4 = stan konta karty SIM w zł,
// field5 = data ważności konta jako liczba RRRRMMDD.
// ============================================================================
"use strict";

const CHANNEL_ID = 3623600;
// 1000 wpisów to ponad 30 dni (24 pomiary na dobę = 720) z zapasem na restarty.
const FEED_URL = `https://api.thingspeak.com/channels/${CHANNEL_ID}/feeds.json?results=1000&status=true`;
const FETCH_TIMEOUT_MS = 20000;
const REFRESH_MS = 5 * 60 * 1000;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Odczyt przychodzi co godzinę, więc 2 godziny ciszy to co najmniej jedna
// pominięta wysyłka.
const STALE_AFTER_MS = 2 * HOUR;
// Przy większej przerwie linia wykresu się urywa, zamiast łączyć odległe punkty.
const GAP_MS = 1.5 * HOUR;

const RANGES = {
  "24h": { length: DAY, text: "ostatnich 24 godzin" },
  "7d": { length: 7 * DAY, text: "ostatnich 7 dni" },
  "30d": { length: 30 * DAY, text: "ostatnich 30 dni" },
};
const RESTARTS_SHOWN = 4;

// Progi mocy sygnału LTE (RSRP) takie same jak w programie termometru (gsm.cpp).
const SIGNAL_LEVELS = [[-90, "bardzo dobry"], [-100, "dobry"], [-110, "średni"], [-120, "słaby"]];

// Kiedy prosić o doładowanie: tak samo jak w SMS-ach termometru (sim_account.h).
const LOW_BALANCE_PLN = 2;
const EXPIRY_WARNING_DAYS = 2;

const CACHE_KEY = "termometr-dane";
const RANGE_KEY = "termometr-okres";

const $ = (id) => document.getElementById(id);

let data = null;          // { measurements, restarts, account, fetchedAt }
let fetchFailed = false;
let loading = false;
let range = "24h";
let showAllRestarts = false;

// ---------------------------------------------------------------- pamięć
// Przeglądarka może blokować localStorage (tryb prywatny); strona działa i bez niego.
function remember(key, value) {
  try { localStorage.setItem(key, value); } catch { /* bez zapisu */ }
}
function recall(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

// ---------------------------------------------------------------- formaty
// Zawsze czas polski, także gdy telefon jest za granicą.
const ZONE = "Europe/Warsaw";
const formatter = (options) => new Intl.DateTimeFormat("pl-PL", { timeZone: ZONE, ...options });
const timeFormat = formatter({ hour: "2-digit", minute: "2-digit" });
const dayFormat = formatter({ day: "2-digit", month: "2-digit" });
const weekdayFormat = formatter({ weekday: "short", day: "numeric" });
const keyFormat = formatter({ year: "numeric", month: "2-digit", day: "2-digit" });
const hourFormat = formatter({ hour: "2-digit", hourCycle: "h23" });

function formatWhen(ms) {
  const day = keyFormat.format(ms);
  const time = timeFormat.format(ms);
  if (day === keyFormat.format(Date.now())) return `dziś, ${time}`;
  return `${dayFormat.format(ms)}, ${time}`;
}

const formatNumber = (value, digits) =>
  value.toLocaleString("pl-PL", { minimumFractionDigits: digits, maximumFractionDigits: digits })
    .replace("-", "\u2212");
// Zaokrąglenie przed formatowaniem, żeby -0,04 nie wyszło jako "-0,0".
const formatTemperature = (value) => `${formatNumber(Math.round(value * 10) / 10 + 0, 1)} °C`;
const formatSignal = (value) => `${formatNumber(value, 0)} dBm`;

function formatDuration(minutes) {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  if (minutes < 48 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = Math.round(minutes - hours * 60);
    return hours < 3 && rest > 0 && rest < 60 ? `${hours} godz. ${rest} min` : `${Math.round(minutes / 60)} godz.`;
  }
  return `${Math.round(minutes / (24 * 60))} dni`;
}

function signalText(dbm) {
  const level = SIGNAL_LEVELS.find(([limit]) => dbm >= limit);
  return level ? level[1] : "bardzo słaby";
}

// ---------------------------------------------------------------- dane
// Puste pole to null, a Number(null) dałoby 0 °C, stąd osobny warunek.
function toNumber(text) {
  if (text === null || text === undefined || String(text).trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function parseFeeds(feeds) {
  const measurements = [];
  const restarts = [];
  let account = null; // najnowszy znany stan konta
  for (const feed of feeds) {
    const time = Date.parse(feed.created_at);
    if (!Number.isFinite(time)) continue;
    const temperature = toNumber(feed.field1);
    const outage = toNumber(feed.field2);
    if (temperature !== null) measurements.push({ time, temperature, signal: toNumber(feed.field3) });
    const balance = toNumber(feed.field4);
    if (balance !== null && (account === null || time > account.time)) {
      account = { time, balance, valid: toNumber(feed.field5) };
    }
    if (outage !== null) {
      const cause = String(feed.status ?? "").replace(/^Restart:\s*/, "").trim();
      restarts.push({ time, outage, cause: cause || "nieznana przyczyna" });
    }
  }
  measurements.sort((a, b) => a.time - b.time);
  restarts.sort((a, b) => b.time - a.time);
  return { measurements, restarts, account };
}

async function load() {
  if (loading) return;
  loading = true;
  $("refresh").disabled = true;
  $("content").classList.add("loading");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(FEED_URL, { cache: "no-store", signal: abort.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    if (!Array.isArray(json.feeds)) throw new Error("Odpowiedź bez pomiarów");
    const fetchedAt = Date.now();
    data = { ...parseFeeds(json.feeds), fetchedAt };
    fetchFailed = false;
    remember(CACHE_KEY, JSON.stringify({ feeds: json.feeds, fetchedAt }));
  } catch (error) {
    console.error("Pobieranie danych:", error);
    fetchFailed = true;
  } finally {
    clearTimeout(timer);
    loading = false;
    $("refresh").disabled = false;
    $("content").classList.remove("loading");
    render();
  }
}

// ---------------------------------------------------------------- wykres
function svg(name, attributes = {}, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

// Okrągłe wartości na osi pionowej, najwyżej ok. 5 kresek.
function verticalTicks(values, minSpan) {
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (high - low < minSpan) {
    const middle = (low + high) / 2;
    low = middle - minSpan / 2;
    high = middle + minSpan / 2;
  }
  const step = [1, 2, 5, 10, 20, 50].find((s) => (high - low) / s <= 4) ?? 100;
  const ticks = [];
  for (let v = Math.floor(low / step) * step; v < high + step; v += step) ticks.push(v);
  return ticks;
}

// Kreski czasu wypadają o okrągłych godzinach albo północach czasu polskiego.
function timeTicks(from, to, width) {
  const length = to - from;
  const ticks = [];
  for (let t = Math.ceil(from / HOUR) * HOUR; t <= to; t += HOUR) {
    const hour = Number(hourFormat.format(t));
    if (length <= DAY) {
      if (hour % (width < 480 ? 6 : 3) === 0) ticks.push([t, timeFormat.format(t)]);
    } else if (hour === 0) {
      ticks.push([t, length <= 7 * DAY ? weekdayFormat.format(t) : dayFormat.format(t)]);
    }
  }
  const limit = Math.max(2, Math.floor(width / 48));
  const skip = Math.ceil(ticks.length / limit);
  return ticks.filter((_, index) => (ticks.length - 1 - index) % skip === 0);
}

function drawChart(container, points, options) {
  const previous = container.selected; // punkt wskazany przed odświeżeniem
  container.replaceChildren();
  container.onpointermove = container.onpointerdown = container.onpointerleave = null;
  container.onkeydown = container.onblur = null;
  const height = options.height;
  container.setAttribute("aria-label", options.summary);

  if (points.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.style.height = `${height}px`;
    empty.textContent = options.emptyText;
    container.append(empty);
    return;
  }

  const width = container.clientWidth;
  const margin = { top: 10, right: 12, bottom: 24, left: 38 };
  const { from, to } = options;
  const ticks = verticalTicks(points.map((p) => p.value), options.minSpan);
  const low = ticks[0];
  const high = ticks[ticks.length - 1];
  const x = (t) => margin.left + ((t - from) / (to - from)) * (width - margin.left - margin.right);
  const y = (v) => margin.top + ((high - v) / (high - low)) * (height - margin.top - margin.bottom);
  const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, height, "aria-hidden": "true" });

  for (const tick of ticks) {
    const line = { x1: margin.left, x2: width - margin.right, y1: y(tick), y2: y(tick) };
    // Linia zera wyróżniona: poniżej niej jest mróz.
    const name = options.markZero && tick === 0 ? "zero" : tick === low ? "axis" : "grid";
    root.append(svg("line", { ...line, class: name }));
    root.append(svg("text", { x: margin.left - 8, y: y(tick) + 4, "text-anchor": "end" }, formatNumber(tick, 0)));
  }
  for (const [time, label] of timeTicks(from, to, width - margin.left)) {
    // Podpis przy prawej krawędzi cofamy, żeby się nie uciął (cyfra ma ok. 7 px,
    // więc połowa podpisu to ok. 3,5 px na znak).
    const position = Math.min(x(time), width - label.length * 3.5);
    root.append(svg("text", { x: position, y: height - 6, "text-anchor": "middle" }, label));
  }

  // Osobna linia dla każdego ciągu pomiarów bez przerwy.
  let segment = [];
  const flush = () => {
    if (segment.length === 1) {
      root.append(svg("circle", { cx: x(segment[0].time), cy: y(segment[0].value), r: 2.5, fill: options.color }));
    } else if (segment.length > 1) {
      const path = segment.map((p, i) => `${i ? "L" : "M"}${x(p.time).toFixed(1)} ${y(p.value).toFixed(1)}`).join("");
      root.append(svg("path", { d: path, class: "line", stroke: options.color }));
    }
    segment = [];
  };
  for (const point of points) {
    if (segment.length && point.time - segment[segment.length - 1].time > GAP_MS) flush();
    segment.push(point);
  }
  flush();

  const last = points[points.length - 1];
  root.append(svg("circle", { cx: x(last.time), cy: y(last.value), r: 5, class: "dot", fill: options.color }));

  // Odczyt wskazanego punktu: palcem, myszą albo strzałkami.
  const cross = svg("line", { y1: margin.top, y2: height - margin.bottom, class: "cross", visibility: "hidden" });
  const marker = svg("circle", { r: 5, class: "dot", fill: options.color, visibility: "hidden" });
  root.append(cross, marker);
  const tooltip = document.createElement("div");
  tooltip.className = "tooltip";
  tooltip.hidden = true;
  const valueText = document.createElement("strong");
  const timeText = document.createElement("span");
  tooltip.append(valueText, timeText);
  container.append(root, tooltip);

  let current = -1;
  const select = (index) => {
    current = index;
    const point = points[index];
    container.selected = point.time;
    const px = x(point.time);
    cross.setAttribute("x1", px);
    cross.setAttribute("x2", px);
    marker.setAttribute("cx", px);
    marker.setAttribute("cy", y(point.value));
    cross.setAttribute("visibility", "visible");
    marker.setAttribute("visibility", "visible");
    valueText.textContent = options.format(point.value);
    timeText.textContent = formatWhen(point.time);
    tooltip.hidden = false;
    // Dymek obok linii, po stronie, gdzie jest miejsce.
    const left = px + 12 + tooltip.offsetWidth > width ? px - 12 - tooltip.offsetWidth : px + 12;
    tooltip.style.transform = `translate(${Math.max(0, left)}px, ${margin.top}px)`;
  };
  const clear = () => {
    current = -1;
    container.selected = undefined;
    tooltip.hidden = true;
    cross.setAttribute("visibility", "hidden");
    marker.setAttribute("visibility", "hidden");
  };
  const pick = (event) => {
    const pointerX = event.clientX - container.getBoundingClientRect().left;
    let best = 0;
    points.forEach((p, i) => {
      if (Math.abs(x(p.time) - pointerX) < Math.abs(x(points[best].time) - pointerX)) best = i;
    });
    select(best);
  };
  container.onpointermove = pick;
  container.onpointerdown = pick;
  // Po dotknięciu palcem dymek zostaje, znika tylko po zjechaniu myszą.
  container.onpointerleave = (event) => { if (event.pointerType === "mouse") clear(); };
  container.onblur = clear;
  container.onkeydown = (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (event.key === "Escape") clear();
    if (!step) return;
    event.preventDefault();
    const start = current < 0 ? points.length - (step < 0 ? 0 : 1) : current;
    select(Math.min(points.length - 1, Math.max(0, start + step)));
  };
  const restored = points.findIndex((p) => p.time === previous);
  if (restored >= 0) select(restored);
}

// ---------------------------------------------------------------- widok
function renderHero(now) {
  const last = data?.measurements.at(-1);
  const age = last ? now - last.time : 0;
  const stale = Boolean(last) && age > STALE_AFTER_MS;
  const notice = $("notice");

  if (last) {
    $("heroLabel").textContent = stale ? "Ostatni znany odczyt" : "Temperatura";
    $("heroValue").textContent = formatTemperature(last.temperature);
    $("heroTime").textContent = `${formatWhen(last.time)} (${formatDuration(Math.max(0, age) / MINUTE)} temu)`;
  } else {
    $("heroValue").textContent = "–";
    $("heroTime").textContent = fetchFailed ? "Brak danych" : "Kanał nie ma jeszcze pomiarów";
  }
  $("heroValue").classList.toggle("stale", stale);

  // Bez połączenia nie wiadomo, czy termometr milczy, więc mówimy tylko o połączeniu.
  if (fetchFailed) {
    notice.textContent = "Nie udało się pobrać danych. Sprawdź internet i naciśnij Odśwież." +
      (data ? ` Widzisz dane pobrane: ${formatWhen(data.fetchedAt)}.` : "");
  } else if (stale) {
    notice.textContent = `Od ${formatDuration(age / MINUTE)} nie ma nowych danych. Termometr może nie mieć prądu albo zasięgu.`;
  }
  notice.hidden = !(fetchFailed || stale);
}

// Średnia liczona najpierw w każdej godzinie, żeby gęstsze pomiary (np. po
// restarcie) nie ważyły więcej niż zwykłe.
function hourlyMean(measurements) {
  const hours = new Map();
  for (const { time, temperature } of measurements) {
    const key = Math.floor(time / HOUR);
    const hour = hours.get(key) ?? { sum: 0, count: 0 };
    hour.sum += temperature;
    hour.count += 1;
    hours.set(key, hour);
  }
  let sum = 0;
  for (const hour of hours.values()) sum += hour.sum / hour.count;
  return sum / hours.size;
}

function renderStats(measurements) {
  const empty = measurements.length === 0;
  const byTemperature = [...measurements].sort((a, b) => a.temperature - b.temperature);
  const low = byTemperature[0];
  const high = byTemperature[byTemperature.length - 1];
  $("minValue").textContent = empty ? "–" : formatTemperature(low.temperature);
  $("minTime").textContent = empty ? "" : formatWhen(low.time);
  $("avgValue").textContent = empty ? "–" : formatTemperature(hourlyMean(measurements));
  $("maxValue").textContent = empty ? "–" : formatTemperature(high.temperature);
  $("maxTime").textContent = empty ? "" : formatWhen(high.time);
}

function renderRestarts(restarts) {
  const list = $("restartList");
  const more = $("restartMore");
  list.replaceChildren();
  $("restartSummary").textContent = restarts.length === 0
    ? `Bez restartów w ciągu ${RANGES[range].text}.`
    : `W ciągu ${RANGES[range].text}: ${restarts.length}. Długość przerwy może być zawyżona o ok. 15 minut.`;
  for (const restart of showAllRestarts ? restarts : restarts.slice(0, RESTARTS_SHOWN)) {
    const item = document.createElement("li");
    const cause = document.createElement("div");
    cause.textContent = restart.cause.charAt(0).toUpperCase() + restart.cause.slice(1);
    const when = document.createElement("div");
    when.className = "muted";
    const outage = restart.outage < 0 ? "przerwa nieznana" : `przerwa ok. ${formatDuration(restart.outage)}`;
    when.textContent = `${formatWhen(restart.time)}, ${outage}`;
    item.append(cause, when);
    list.append(item);
  }
  more.hidden = restarts.length <= RESTARTS_SHOWN;
  more.textContent = showAllRestarts ? "Pokaż tylko ostatnie" : `Pokaż wszystkie (${restarts.length})`;
}

// Data RRRRMMDD jako początek dnia w UTC; służy tylko do liczenia dni i wypisania.
function dateFromNumber(value) {
  const ms = Date.UTC(Math.floor(value / 10000), (Math.floor(value / 100) % 100) - 1, value % 100);
  return Number.isFinite(ms) ? ms : null;
}

function renderAccount(now) {
  const account = data?.account ?? null;
  $("accountCard").hidden = account === null;
  if (account === null) return;

  $("accountBalance").textContent = `${formatNumber(account.balance, 2)} zł`;
  const valid = account.valid === null ? null : dateFromNumber(account.valid);
  let daysLeft = null;
  if (valid !== null) {
    const [day, month, year] = keyFormat.format(now).split(".").map(Number);
    daysLeft = Math.round((valid - Date.UTC(year, month - 1, day)) / DAY);
  }
  $("accountValid").textContent = valid === null ? "–"
    : new Date(valid).toLocaleDateString("pl-PL", { timeZone: "UTC", day: "2-digit", month: "2-digit", year: "numeric" });
  $("accountDays").textContent = daysLeft === null ? ""
    : daysLeft < 0 ? "termin minął" : daysLeft === 0 ? "ostatni dzień" : daysLeft === 1 ? "jeszcze 1 dzień" : `jeszcze ${daysLeft} dni`;

  const expiring = daysLeft !== null && daysLeft <= EXPIRY_WARNING_DAYS;
  const low = account.balance < LOW_BALANCE_PLN;
  $("accountWarning").hidden = !(expiring || low);
  $("accountWarning").textContent = expiring
    ? "Doładuj kartę. Po terminie termometr przestanie wysyłać dane."
    : "Doładuj kartę. Na koncie zostało mało środków.";
  $("accountChecked").textContent = `Sprawdzone: ${formatWhen(account.time)}. Termometr sprawdza konto raz dziennie.`;
}

function renderTable(measurements) {
  const rows = [...measurements].reverse().map((m) => {
    const row = document.createElement("tr");
    const signal = m.signal === null ? "–" : formatSignal(m.signal);
    for (const text of [formatWhen(m.time), formatTemperature(m.temperature), signal]) {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  });
  $("tableBody").replaceChildren(...rows);
}

function renderCharts(now, from, measurements) {
  const common = { from, to: now };
  const temperatures = measurements.map((m) => ({ time: m.time, value: m.temperature }));
  const signals = measurements.filter((m) => m.signal !== null).map((m) => ({ time: m.time, value: m.signal }));
  const emptyText = data ? `Brak pomiarów w ciągu ${RANGES[range].text}.` : "Brak danych.";
  drawChart($("temperatureChart"), temperatures, {
    ...common, height: 240, minSpan: 4, markZero: true, format: formatTemperature,
    color: "var(--temperature)", emptyText, summary: `Wykres temperatury z ${RANGES[range].text}`,
  });
  drawChart($("signalChart"), signals, {
    ...common, height: 140, minSpan: 20, markZero: false,
    format: (v) => `${formatSignal(v)}, ${signalText(v)}`,
    color: "var(--signal)", emptyText, summary: `Wykres zasięgu z ${RANGES[range].text}`,
  });
  const last = signals[signals.length - 1];
  $("signalNow").textContent = last
    ? `Ostatnio ${signalText(last.value)}. Im bliżej zera, tym lepiej.`
    : "";
}

function render() {
  const now = Date.now();
  const from = now - RANGES[range].length;
  const inRange = (entry) => entry.time >= from && entry.time <= now;
  const measurements = data ? data.measurements.filter(inRange) : [];
  for (const button of document.querySelectorAll("[data-range]")) {
    button.setAttribute("aria-pressed", String(button.dataset.range === range));
  }
  renderHero(now);
  renderCharts(now, from, measurements);
  renderStats(measurements);
  renderAccount(now);
  renderRestarts(data ? data.restarts.filter(inRange) : []);
  renderTable(measurements);
}

// ---------------------------------------------------------------- start
for (const button of document.querySelectorAll("[data-range]")) {
  button.addEventListener("click", () => {
    range = button.dataset.range;
    showAllRestarts = false;
    remember(RANGE_KEY, range);
    render();
  });
}
$("refresh").addEventListener("click", load);
$("restartMore").addEventListener("click", () => {
  showAllRestarts = !showAllRestarts;
  render();
});

const savedRange = recall(RANGE_KEY);
if (savedRange !== null && Object.hasOwn(RANGES, savedRange)) range = savedRange;
try {
  const cached = JSON.parse(recall(CACHE_KEY));
  if (cached && Array.isArray(cached.feeds)) data = { ...parseFeeds(cached.feeds), fetchedAt: cached.fetchedAt };
} catch { /* uszkodzony zapis: po prostu pobierzemy dane od nowa */ }
if (data) render(); // od razu ostatnio pobrane dane, zanim przyjdą nowe

let drawnWidth = document.documentElement.clientWidth;
window.addEventListener("resize", () => {
  if (document.documentElement.clientWidth === drawnWidth) return;
  drawnWidth = document.documentElement.clientWidth;
  if (data) render();
});
// Telefon wstrzymuje stronę w tle, więc po powrocie pobieramy dane od razu.
document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
load();
