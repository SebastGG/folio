/**
 * shared.js — Gemeinsame Logik der Oberfläche
 * ===========================================
 * Enthält: State, Berechnungen, API-Calls, Datenhaltung
 * Enthält NICHT: Chart-Rendering, DOM-Manipulation, UI-Events
 *
 * !! REFACTORING-REGEL !!
 * Bestehenden Code ÄNDERN, keinen neuen Code hinzufügen.
 * Neue Features → bestehende Funktion erweitern.
 *
 * Wird geladen von:
 *   desktop.html → <script src="/static/shared.js"></script>
 * Die frühere Mobilansicht ist der Android-App gewichen (Repo folio-android),
 * die nur über die API spricht und nichts von hier lädt.
 */

'use strict';

// ╔══════════════════════════════════════════════════════════╗
// ║  1. GLOBALER STATE — Eine Wahrheit für alle Seiten        ║
// ╚══════════════════════════════════════════════════════════╝

// Kursdaten
var allCandles   = [];   // Alle Tageskerzen des aktuellen Views (Index oder Ticker)
var _lastCandles = [];   // Gefärbte + aggregierte Kerzen (nach applyPeriod)
var _volumeData  = [];   // Volumen-Daten (Tagesebene)
// Stundenkerzen des angezeigten Einzelwerts (nur Desktop, Zeitrahmen 1H). time ist die
// Börsen-Ortszeit als UTC-Sekunden — so beschriftet LightweightCharts die Achse in
// New Yorker (bzw. Frankfurter …) Zeit statt in UTC.
var _stundenKerzen = [];
var _stundenSym    = null;   // zu welchem Ticker _stundenKerzen gehören
var _stundenTag    = {};     // 'YYYY-MM-DD' → erste Kerze der regulären Sitzung dieses Tages

// Portfolio / Baskets
var WEIGHTS       = {};  // { AAPL: 10, GOOGL: 5 } — Anzahl Aktien pro Ticker
var TICKERS       = [];  // Alle Ticker mit Daten in der DB
var baskets       = {};  // { basket_id: { name, weights, period, tf, ... } }
var currentBasket = '';  // Aktiver Basket-ID
// Automatisches Screening (main.py): Stand der Läufe, den dieser Browser geladen
// hat — geht beim Speichern mit, damit der Server Nacht-Treffer wieder einmischt,
// die dieser Tab noch nicht kennt. Dazu der jüngste Lauf für die „neu"-Marke.
var screenerAutoStand   = 0;
var screenerAutoLetzter = null;
// Aussehen (pro Nutzer in der Config gespeichert). Defaults = bisheriges Aussehen.
// chartBg (optional) = eigene Hintergrundfarbe des Charts, '' bedeutet „wie Theme".
var appearance    = { theme: 'light', contrast: 'normal', fontSize: 'compact', accent: 'green' };
// Fenstergrößen und geschlossene Fenster der Desktop-Oberfläche. Reist mit der
// Config (/api/config) und wird beim Speichern unverändert zurückgeschickt.
var _layout       = {};
var currentView   = 'index'; // 'index' oder Ticker-Symbol z.B. 'AAPL'

// Chart-Einstellungen
var currentPeriod = 180;  // Tage (0 = All)
var currentTF     = '1D'; // '1H', '1D', '1W', '1M' — gewählt; gezeichnet wird chartTF()
var logScale      = false;
var indicators    = { ma50: false, ma200: false, reg: false, volma: true };   // volma: Volumen-Durchschnitt

// Performance
var perfData = {}; // { AAPL: { price, d1, d5, d22, d66, ytd, since } }

// Zeichnungen (wird von desktop.js genutzt)
var drawings = [];

// Interner State
var _dataMap         = {}; // { AAPL: [{time, open, high, low, close, volume}] }
var tickerCurrencies = {}; // { AAPL: 'USD', HLMA.L: 'GBp', SAP.DE: 'EUR' }
var _fxDataMap       = {}; // { 'EURUSD=X': [...], 'GBPUSD=X': [...] }

// ╔══════════════════════════════════════════════════════════╗
// ║  1b. LAUFPROTOKOLL                                        ║
// ╚══════════════════════════════════════════════════════════╝
// Ringpuffer im Browser. Jeder Eintrag hat eine Stufe 1–10; angezeigt wird alles
// bis zum eingestellten Detailgrad (1 = nur Fehler, 10 = jeder Einzelschritt).
// Faustregel für neue Aufrufe:
//   1 Fehler · 2 Warnungen · 3 Ergebnis einer Aktion · 4 Start einer Aktion
//   5 Teilschritte · 6 Netzabrufe gebündelt · 7 einzelner Netzabruf
//   8 Rendern/Zeichnen · 9 Zwischenwerte · 10 alles

/** HTML-Maskierung für eingebettete Fremdtexte (Tickernamen, Fehlermeldungen). */
function escHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** Eurobetrag deutsch: fmtEur(1234.5) → "1.235 €", fmtEur(1234.5, 2) → "1.234,50 €". */
function fmtEur(v, dec) {
    var n = Number(v) || 0;
    return n.toLocaleString('de-DE', { minimumFractionDigits: dec || 0,
                                       maximumFractionDigits: dec || 0 }) + ' €';
}

/** Wie fmtEur, aber mit ausdrücklichem Vorzeichen (für Veränderungen). */
function fmtEurSign(v, dec) {
    return ((Number(v) || 0) >= 0 ? '+' : '') + fmtEur(v, dec);
}

var LOG_MAX     = 800;     // Ringpuffer-Größe
var logEntries  = [];      // [{ t: Date, lvl: 1..10, tag, msg }]
var logLevel    = 3;       // Detailgrad, aus localStorage wiederhergestellt
var _logSeq     = 0;
var _logT0      = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;

try {
    var _lvl = parseInt(localStorage.getItem('folio.logLevel'), 10);
    if (_lvl >= 1 && _lvl <= 10) logLevel = _lvl;
} catch (e) {}

/**
 * Schreibt einen Protokolleintrag.
 * @param {number} lvl 1–10, siehe Faustregel oben
 * @param {string} tag Kurzer Bereich, z.B. 'Kurse', 'IBKR', 'Chart'
 * @param {string} msg Meldung
 */
function logIt(lvl, tag, msg) {
    var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    logEntries.push({
        n:   ++_logSeq,
        t:   new Date(),
        ms:  Math.round(now - _logT0),
        lvl: lvl,
        tag: tag || '',
        msg: String(msg)
    });
    if (logEntries.length > LOG_MAX) logEntries.splice(0, logEntries.length - LOG_MAX);
    if (lvl <= 2 && typeof console !== 'undefined') {
        (lvl === 1 ? console.error : console.warn)('[' + tag + '] ' + msg);
    }
    if (typeof renderLog === 'function') renderLog();
}

/** Misst die Dauer eines Abschnitts: var done = logTimer(4,'Kurse','Refresh'); … done(); */
function logTimer(lvl, tag, msg) {
    var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    logIt(lvl, tag, msg + ' …');
    return function(suffix) {
        var dt = ((typeof performance !== 'undefined' && performance.now ? performance.now() : 0) - t0);
        logIt(lvl, tag, msg + ' fertig' + (suffix ? ' — ' + suffix : '') + ' (' + Math.round(dt) + ' ms)');
    };
}

function setLogLevel(v) {
    var n = parseInt(v, 10);
    if (isNaN(n)) n = 3;                       // nicht `|| 3` — das verschluckt die 0
    n = Math.max(1, Math.min(10, n));
    logLevel = n;
    try { localStorage.setItem('folio.logLevel', String(n)); } catch (e) {}
    logIt(1, 'Log', 'Detailgrad auf ' + n + ' gesetzt');   // Stufe 1 → immer sichtbar
    if (typeof renderLog === 'function') renderLog();
}

function clearLog() {
    logEntries = [];
    if (typeof renderLog === 'function') renderLog();
}

// Unerwartete Fehler landen ebenfalls im Protokoll — sonst sieht der Benutzer nur,
// dass „nichts passiert" ist.
if (typeof window !== 'undefined') {
    window.addEventListener('error', function(e) {
        logIt(1, 'Fehler', (e.message || 'Fehler') + ' @ ' + (e.filename || '').split('/').pop() + ':' + e.lineno);
    });
    window.addEventListener('unhandledrejection', function(e) {
        logIt(1, 'Fehler', 'Unbehandelt: ' + ((e.reason && e.reason.message) || e.reason));
    });
}

// ── Währungssymbol für die aktuelle Basket-Basiswährung ──────────────
var _CUR_SYMBOLS = { USD: '$', EUR: '€', GBP: '£', CHF: 'Fr.', JPY: '¥', CAD: 'C$', AUD: 'A$' };
function basketCurSymbol() {
    var b = baskets[currentBasket] || {};
    return _CUR_SYMBOLS[b.baseCurrency || 'USD'] || (b.baseCurrency || '$');
}
function tickerCurSymbol(sym) {
    var c = tickerCurrencies[sym];
    if (!c) return basketCurSymbol();
    if (c === 'GBp') return 'p';
    return _CUR_SYMBOLS[c] || c;
}

// ╔══════════════════════════════════════════════════════════╗
// ║  2. BERECHNUNGEN                                          ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Einfacher gleitender Durchschnitt (SMA) der Schlusskurse.
 * @returns {Array} [{time, value}] ab der period-ten Kerze
 */
function calcMA(candles, period) {
    return calcGD(candles, period, 'sma');
}

/**
 * Gleitender Durchschnitt der Schlusskurse nach Berechnungsregel `art`:
 *   sma  einfach: Mittel der letzten n Schlusskurse
 *   ema  exponentiell: α = 2/(n+1), Startwert = SMA der ersten n Kerzen
 *   wma  linear gewichtet: jüngste Kerze Gewicht n, die älteste im Fenster 1
 * Ein Wert entsteht erst ab der n-ten Kerze – davor gibt es keinen.
 * Weil über die ganze Kursgeschichte gerechnet wird, ist der Startwert der EMA
 * im sichtbaren Bereich längst ausgeklungen.
 * Mit `feld` = 'volume' wird statt der Schlusskurse das Volumen gemittelt (fehlt es, zählt 0).
 */
function calcGD(candles, period, art, feld) {
    var n = Math.floor(period), out = [], i, j, s;
    if (!candles || !(n >= 1) || candles.length < n) return out;
    var w = feld ? function(c) { return c[feld] || 0; } : function(c) { return c.close; };
    if (art === 'ema') {
        for (s = 0, i = 0; i < n; i++) s += w(candles[i]);
        var ema = s / n, a = 2 / (n + 1);
        out.push({ time: candles[n - 1].time, value: ema });
        for (i = n; i < candles.length; i++) {
            ema = a * w(candles[i]) + (1 - a) * ema;
            out.push({ time: candles[i].time, value: ema });
        }
        return out;
    }
    var gewichtet = art === 'wma', nenner = gewichtet ? n * (n + 1) / 2 : n;
    for (i = n - 1; i < candles.length; i++) {
        for (s = 0, j = 0; j < n; j++) s += w(candles[i - j]) * (gewichtet ? n - j : 1);
        out.push({ time: candles[i].time, value: s / nenner });
    }
    return out;
}

// ── Gleitende Durchschnitte: Einstellungen ────────────────────────────────────
// Anzahl, Länge, Berechnungsregel, Basis und Farbe stehen pro Benutzer in
// appearance.chart.mas (Einstellungen → Gleitende Durchschnitte); an/aus je
// Linie in indicators[id] (Knöpfe in der Werkzeugleiste). Die Vorgabe sind die
// bisherigen MA50/MA200 mit denselben Kennungen – die Android-App liest
// indicators.ma50/ma200 weiter als Startwert.
var GD_ARTEN  = { sma: 'SMA – einfach', ema: 'EMA – exponentiell', wma: 'WMA – linear gewichtet' };
var GD_KURZ   = { sma: 'MA', ema: 'EMA', wma: 'WMA' };
var GD_BASEN  = { tag: 'Tageskerzen', kerze: 'Kerzen der Zeitebene' };
var GD_BREITEN = [1, 1.5, 2, 3];
var GD_FARBEN = ['#2962ff', '#f5a623', '#26a69a', '#e91e63', '#8e44ad', '#795548', '#00acc1', '#9e9d24'];
var GD_MAX = 8, GD_LAENGE_MAX = 1000;
var GD_VORGABE = [
    { id: 'ma50',  laenge: 50,  art: 'sma', basis: 'tag', farbe: '#2962ff', breite: 1.5 },
    { id: 'ma200', laenge: 200, art: 'sma', basis: 'tag', farbe: '#f5a623', breite: 1.5 },
];

/** Gespeicherte Liste prüfen; Unbrauchbares wird auf die Vorgabe des Felds gesetzt. */
function gdNormalisieren(liste) {
    if (!Array.isArray(liste)) return GD_VORGABE.map(function(m) { return Object.assign({}, m); });
    var ids = {};
    return liste.filter(function(m) {
        return m && /^[a-z0-9_]{1,24}$/.test(String(m.id || '')) && !ids[m.id] && (ids[m.id] = true);
    }).slice(0, GD_MAX).map(function(m, i) {
        var laenge = Math.floor(Number(m.laenge));
        return {
            id:     m.id,
            laenge: laenge >= 1 && laenge <= GD_LAENGE_MAX ? laenge : 50,
            art:    GD_ARTEN[m.art] ? m.art : 'sma',
            basis:  GD_BASEN[m.basis] ? m.basis : 'tag',
            farbe:  /^#[0-9a-f]{6}$/i.test(String(m.farbe || '')) ? m.farbe : GD_FARBEN[i % GD_FARBEN.length],
            breite: GD_BREITEN.indexOf(Number(m.breite)) >= 0 ? Number(m.breite) : 1.5,
        };
    });
}

/** Die eingestellten gleitenden Durchschnitte (geprüft; Vorgabe, wenn nie eingestellt). */
function gdListe() {
    return gdNormalisieren(appearance && appearance.chart && appearance.chart.mas);
}

/** Kurzname für Knopf und Liste: „MA50", „EMA21", bei Basis Zeitebene mit „·K". */
function gdName(ma) {
    return (GD_KURZ[ma.art] || 'MA') + ma.laenge + (ma.basis === 'kerze' ? '·K' : '');
}

/** Ausführliche Beschreibung für den Tooltip. */
function gdBeschreibung(ma) {
    return GD_ARTEN[ma.art] + ' über ' + ma.laenge
        + (ma.basis === 'kerze' ? ' Kerzen der eingestellten Zeitebene'
                                : ' Handelstage – aus Tageskerzen, auf jeder Zeitebene dieselbe Linie');
}

/**
 * Werte eines gleitenden Durchschnitts für die gezeigten Kerzen.
 *
 * Gerechnet wird immer über die ganze Kursgeschichte, nicht nur über den gewählten
 * Zeitraum – sonst läge der Anlauf von n Kerzen im Bild selbst (bis v1.26.0 fehlte
 * so der MA200 bei 6 Monaten ganz). Je gezeigter Kerze steht höchstens ein Wert,
 * damit die Linie keine eigenen Zeitpunkte auf die Achse bringt (LightweightCharts
 * baut die Zeitachse aus allen Serien).
 *
 * Basis 'tag' (Vorgabe): aus den Tageskerzen, auf jeder Zeitebene dieselbe Linie
 *   1D      der Tageswert
 *   1W, 1M  der Wert am letzten Handelstag der Periode – wie der Schlusskurs der Kerze
 *   1H      der Wert des Handelstags der Stunde (Linie in Tagesstufen, auch in Vor-
 *           und Nachbörse); fehlt der Tag in den Tageskursen, gilt der letzte davor
 * Basis 'kerze': aus den Kerzen der eingestellten Zeitebene (50 Wochen, 50 Stunden …)
 *
 * @param {Array}  agg        - die gezeigten Kerzen der gewählten Kerzengröße
 * @param {string} tf         - '1H', '1D', '1W', '1M'
 * @param {Array}  tage       - Tageskerzen der ganzen Kursgeschichte (allCandles)
 * @param {Object} ma         - Eintrag aus gdListe()
 * @param {Array}  kerzenAlle - Kerzen der Zeitebene über die ganze Geschichte (nur für 'kerze')
 */
function gdFuerAnsicht(agg, tf, tage, ma, kerzenAlle) {
    if (!agg || !agg.length) return [];
    if (ma.basis === 'kerze') {
        var ab = agg[0].time;
        return calcGD(kerzenAlle || [], ma.laenge, ma.art).filter(function(p) { return p.time >= ab; });
    }
    var werte = calcGD(tage || [], ma.laenge, ma.art);     // [{time: 'YYYY-MM-DD', value}]
    if (!werte.length) return [];

    if (tf === '1W' || tf === '1M') {
        var jePeriode = {};                                  // Periodenbeginn → Wert am letzten Tag
        werte.forEach(function(p) { jePeriode[periodStartFor(p.time, tf)] = p.value; });
        return agg.filter(function(c) { return jePeriode[c.time] !== undefined; })
                  .map(function(c) { return { time: c.time, value: jePeriode[c.time] }; });
    }

    // 1D und 1H: Wert des Tages, sonst der letzte Tag davor (beide Folgen aufsteigend)
    var out = [], i = -1;
    agg.forEach(function(c) {
        var tag = tf === '1H' ? chartTimeToStr(c.time) : c.time;
        while (i + 1 < werte.length && werte[i + 1].time <= tag) i++;
        if (i >= 0) out.push({ time: c.time, value: werte[i].value });
    });
    return out;
}

// ── Volumen-Durchschnitt ──────────────────────────────────────────────────────
// Eine Linie über den Volumenbalken unten im Chart; Länge, Regel, Farbe und Stärke in
// appearance.chart.volMa (Einstellungen → Gleitende Durchschnitte), an/aus wie bei den
// Kurs-Durchschnitten in indicators.volma (Schalter in der Werkzeugleiste).
// Anders als dort zählt sie immer die Kerzen der gezeigten Zeitebene: Eine Wochenkerze
// trägt das Volumen der ganzen Woche – ein Schnitt aus Tagesvolumen läge bei einem
// Fünftel der Balken. Den Wert „Vol∅" in der Kerzenanzeige liefert dieselbe Rechnung.
var VOLMA_VORGABE = { laenge: 20, art: 'sma', farbe: '#2962ff', breite: 1.5 };

/** Gespeicherte Einstellung prüfen; Unbrauchbares wird auf die Vorgabe des Felds gesetzt. */
function volMaNormalisieren(v) {
    v = v && typeof v === 'object' ? v : {};
    var laenge = Math.floor(Number(v.laenge));
    return {
        laenge: laenge >= 1 && laenge <= GD_LAENGE_MAX ? laenge : VOLMA_VORGABE.laenge,
        art:    GD_ARTEN[v.art] ? v.art : VOLMA_VORGABE.art,
        farbe:  /^#[0-9a-f]{6}$/i.test(String(v.farbe || '')) ? v.farbe : VOLMA_VORGABE.farbe,
        breite: GD_BREITEN.indexOf(Number(v.breite)) >= 0 ? Number(v.breite) : VOLMA_VORGABE.breite,
    };
}

/** Die eingestellte Volumen-Linie (geprüft; Vorgabe SMA über 20 Kerzen). */
function volMaEinstellung() {
    return volMaNormalisieren(appearance && appearance.chart && appearance.chart.volMa);
}

/** Kurzname für Knopf und Einstellungen: „Vol MA20", „Vol EMA30". */
function volMaName(vm) {
    return 'Vol ' + (GD_KURZ[vm.art] || 'MA') + vm.laenge;
}

function volMaBeschreibung(vm) {
    return 'Durchschnittsvolumen: ' + GD_ARTEN[vm.art] + ' über ' + vm.laenge + ' Kerzen der eingestellten Zeitebene';
}

/**
 * Durchschnittsvolumen je gezeigter Kerze. Gerechnet über die ganze Geschichte der
 * Zeitebene, nicht nur über den gewählten Zeitraum – sonst läge der Anlauf von n
 * Kerzen im Bild, und die ersten Werte wären Schnitte über weniger Kerzen.
 *
 * @param {Array}  kerzenAlle - Kerzen der Zeitebene über die ganze Geschichte (mit volume)
 * @param {*}      ab         - Zeit der ersten gezeigten Kerze
 * @param {Object} vm         - volMaEinstellung()
 * @returns {Array} [{time, value}] in Stück (unnormiert)
 */
function volMaFuerAnsicht(kerzenAlle, ab, vm) {
    return calcGD(kerzenAlle || [], vm.laenge, vm.art, 'volume').filter(function(p) { return p.time >= ab; });
}

/**
 * Berechnet logarithmische Regression mit Konfidenzband.
 * @param {Array} candles - Array von {time, close}
 * @param {number} stdDev - Anzahl Standardabweichungen für Band
 * @returns {Object} { reg, upper, lower, arr, r2 }
 */
function calcLogReg(candles, stdDev, barsPerYear) {
    if (candles.length < 10) return null;
    var n = candles.length;
    var xs = candles.map(function(_, i) { return i; });
    var ys = candles.map(function(c) { return Math.log(c.close); });
    var xMean = xs.reduce(function(a, b) { return a + b; }, 0) / n;
    var yMean = ys.reduce(function(a, b) { return a + b; }, 0) / n;
    var ssXY = 0, ssXX = 0;
    for (var i = 0; i < n; i++) {
        ssXY += (xs[i] - xMean) * (ys[i] - yMean);
        ssXX += (xs[i] - xMean) * (xs[i] - xMean);
    }
    var slope = ssXY / ssXX;
    var intercept = yMean - slope * xMean;

    // R²
    var ssRes = 0, ssTot = 0;
    for (var i = 0; i < n; i++) {
        var pred = slope * xs[i] + intercept;
        ssRes += (ys[i] - pred) * (ys[i] - pred);
        ssTot += (ys[i] - yMean) * (ys[i] - yMean);
    }
    var r2 = 1 - ssRes / ssTot;

    // Standardabweichung der Residuen
    var se = Math.sqrt(ssRes / (n - 2));

    // ARR = Annual Rate of Return (Steigung × Bars pro Jahr)
    var arr = ((Math.exp(slope * (barsPerYear || 252)) - 1) * 100).toFixed(1);

    var reg = [], upper = [], lower = [];
    candles.forEach(function(c, i) {
        var logVal = slope * i + intercept;
        reg.push({ time: c.time, value: Math.exp(logVal) });
        upper.push({ time: c.time, value: Math.exp(logVal + stdDev * se) });
        lower.push({ time: c.time, value: Math.exp(logVal - stdDev * se) });
    });

    return { reg: reg, upper: upper, lower: lower, arr: arr, r2: r2.toFixed(3) };
}

/**
 * Färbt Kerzen: grün wenn Close >= vorheriger Close, sonst rot.
 * @param {Array} candles - Rohe OHLC-Daten
 * @returns {Array} Kerzen mit color, borderColor, wickColor
 */
function colorCandles(candles) {
    return candles.map(function(c, i) {
        var prevClose = i > 0 ? candles[i - 1].close : c.open;
        var up = c.close >= prevClose;
        // Stundenkerzen außerhalb der regulären Sitzung (Vor-/Nachbörse, s ≠ 0) blasser
        var col = c.s ? (up ? 'rgba(45,138,78,0.42)' : 'rgba(192,57,43,0.42)')
                      : (up ? '#2d8a4e' : '#c0392b');
        return Object.assign({}, c, {
            up:          up,
            color:       col,
            borderColor: col,
            wickColor:   col,
        });
    });
}

/**
 * Montag der Woche eines 'YYYY-MM-DD'-Datums, gerechnet in UTC.
 * Bewusst UTC: `new Date('2026-08-24')` ist UTC-Mitternacht, `getDay()/getDate()`
 * sind aber lokal. In Zeitzonen westlich von Greenwich fiel das Datum dadurch auf
 * den Vortag zurück und eine Woche zerfiel in zwei Kerzen.
 */
function weekStartUTC(dateStr) {
    var d = new Date(dateStr + 'T12:00:00Z');
    var dow = d.getUTCDay();                     // 0 = Sonntag
    d.setUTCDate(d.getUTCDate() - (dow === 0 ? 6 : dow - 1));
    return d.toISOString().slice(0, 10);
}

/** Beginn der Kerzenperiode, in die ein Datum fällt (1D: der Tag selbst). */
function periodStartFor(dateStr, tf) {
    if (tf === '1W') return weekStartUTC(dateStr);
    if (tf === '1M') return dateStr.slice(0, 7) + '-01';
    return dateStr;
}

/**
 * Aggregiert Tageskerzen auf Wochen- oder Monatsebene.
 * @param {Array} candles - Tageskerzen
 * @param {string} tf - '1D', '1W', '1M'
 * @returns {Array} Aggregierte Kerzen
 */
function aggregateCandles(candles, tf) {
    if (tf === '1D' || tf === '1H') return candles;
    var groups = {};
    candles.forEach(function(c) {
        var key = periodStartFor(c.time, tf);
        if (!groups[key]) {
            groups[key] = { time: key, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume || 0 };
        } else {
            groups[key].high   = Math.max(groups[key].high, c.high);
            groups[key].low    = Math.min(groups[key].low, c.low);
            groups[key].close  = c.close;
            groups[key].volume = (groups[key].volume || 0) + (c.volume || 0);
        }
    });
    return Object.values(groups).sort(function(a, b) { return a.time.localeCompare(b.time); });
}

/**
 * Aggregiert Volumen auf Wochen- oder Monatsebene.
 */
function aggregateVolume(candles, tf) {
    if (tf === '1D' || tf === '1H') return candles;
    return aggregateCandles(candles, tf).map(function(c) {
        return { time: c.time, volume: c.volume || 0 };
    });
}

// ╔══════════════════════════════════════════════════════════╗
// ║  3. INDEX-BERECHNUNG                                      ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Berechnet den Portfoliowert an einem Datum.
 * Portfoliowert = Σ(Kurs_i × Anzahl_i) für alle Ticker mit Anzahl > 0
 */
function portfolioValue(dataMap, dateStr) {
    var val = 0;
    Object.keys(WEIGHTS).forEach(function(sym) {
        var w = WEIGHTS[sym];
        if (!w || w === 0) return;
        var bar = (dataMap[sym] || []).find(function(d) { return d.time === dateStr; });
        if (bar && bar.close) val += bar.close * w;
    });
    return val;
}

/**
 * Berechnet die Tagesrendite als gleichgewichteter Durchschnitt.
 */
function dayReturn(dataMap, dateStr, prevDateStr) {
    var rO = 0, rH = 0, rL = 0, rC = 0, n = 0;
    Object.keys(WEIGHTS).forEach(function(sym) {
        if ((WEIGHTS[sym] || 0) === 0) return;
        var bar  = (dataMap[sym] || []).find(function(d) { return d.time === dateStr; });
        var prev = (dataMap[sym] || []).find(function(d) { return d.time === prevDateStr; });
        if (!bar || !prev || prev.close <= 0) return;
        rO += bar.open  / prev.close - 1;
        rH += bar.high  / prev.close - 1;
        rL += bar.low   / prev.close - 1;
        rC += bar.close / prev.close - 1;
        n++;
    });
    if (n === 0) return null;
    return { rO: rO/n, rH: rH/n, rL: rL/n, rC: rC/n };
}

/**
 * Baut den gewichteten Portfolio-Index aus allen Ticker-Daten.
 * Normiert auf Startwert 100.
 * @param {Object} dataMap - { AAPL: [{time, close, ...}] }
 * @returns {Array} [{time, open, high, low, close, volume}]
 */
function buildIndex(dataMap, currencies, baseCurrency, fxDataMap) {
    // ── Wertgewichteter Portfolio-Index ──────────────────────────
    // Index = Portfoliowert / Basis-Portfoliowert × 100
    // Portfoliowert = Σ(Kurs_i × Anzahl_i × FX_i)
    // FX_i = Umrechnungsfaktor zur Basiswährung (Standard: USD)
    // ─────────────────────────────────────────────────────────────
    var _currencies = currencies || {};
    var _baseCur    = baseCurrency || 'USD';
    var _fxMap      = fxDataMap   || {};

    // FX Forward-Fill-Tabellen für alle benötigten Währungspaare
    var _fxSorted = {}, _fxPtrs = {}, _fxLast = {};
    Object.keys(_fxMap).forEach(function(pair) {
        _fxSorted[pair] = (_fxMap[pair] || []).slice().sort(function(a, b) {
            return a.time < b.time ? -1 : 1;
        });
        _fxPtrs[pair] = 0;
        _fxLast[pair] = null;
    });

    // FX-Umrechnungsfaktor für einen Kurs in `cur` → `_baseCur`
    function fxRate(cur) {
        if (!cur || cur === _baseCur) return 1;
        var isGBp = (cur === 'GBp');
        var baseCur3 = isGBp ? 'GBP' : cur;
        var pair = baseCur3 + _baseCur + '=X';
        var bar = _fxLast[pair];
        if (!bar) return 1;  // kein FX-Kurs verfügbar → kein Konvertierung
        return isGBp ? bar.close / 100 : bar.close;
    }

    // Alle Handelstage sammeln
    var datesSet = new Set();
    Object.keys(WEIGHTS).forEach(function(sym) {
        if ((WEIGHTS[sym] || 0) === 0) return;
        (dataMap[sym] || []).forEach(function(d) { datesSet.add(d.time); });
    });
    // Wochenenden aus dem Datum-Set entfernen (Samstag=6, Sonntag=0)
    var dates = Array.from(datesSet).sort().filter(function(d) {
        var day = new Date(d + 'T12:00:00Z').getUTCDay();
        return day !== 0 && day !== 6;
    });
    if (dates.length === 0) return [];

    // Sortierte Arrays + Zeiger pro Ticker für Forward-Fill (O(n) statt O(n²))
    // Fehlt ein Ticker an einem Tag (Wochenende/Feiertag), wird der letzte bekannte Kurs genutzt.
    var _sorted = {}, _ptrs = {}, _last = {};
    Object.keys(WEIGHTS).forEach(function(sym) {
        if ((WEIGHTS[sym] || 0) === 0) return;
        _sorted[sym] = (dataMap[sym] || []).slice().sort(function(a, b) {
            return a.time < b.time ? -1 : 1;
        });
        _ptrs[sym] = 0;
        _last[sym] = null;
    });

    // Zeiger für alle Ticker und FX-Paare bis einschließlich `date` vorwärts schieben
    function advanceTo(date) {
        Object.keys(WEIGHTS).forEach(function(sym) {
            if ((WEIGHTS[sym] || 0) === 0) return;
            var bars = _sorted[sym];
            while (_ptrs[sym] < bars.length && bars[_ptrs[sym]].time <= date) {
                _last[sym] = bars[_ptrs[sym]];
                _ptrs[sym]++;
            }
        });
        Object.keys(_fxSorted).forEach(function(pair) {
            var bars = _fxSorted[pair];
            while (_fxPtrs[pair] < bars.length && bars[_fxPtrs[pair]].time <= date) {
                _fxLast[pair] = bars[_fxPtrs[pair]];
                _fxPtrs[pair]++;
            }
        });
    }

    // Portfoliowert mit Forward-Fill: fehlt ein Ticker-Bar, letzten bekannten Kurs nehmen
    function portVal(field) {
        var val = 0;
        Object.keys(WEIGHTS).forEach(function(sym) {
            var w = WEIGHTS[sym] || 0;
            if (w === 0) return;
            var bar = _last[sym];
            if (bar && bar[field]) {
                var fx = fxRate(_currencies[sym]);
                val += bar[field] * w * fx;
            }
        });
        return val;
    }

    // Basis = Schlusskurs-Portfoliowert am ersten Handelstag
    advanceTo(dates[0]);
    var baseVal = portVal('close');
    if (baseVal === 0) return [];

    // Zeiger zurücksetzen — forEach beginnt ebenfalls bei dates[0]
    Object.keys(WEIGHTS).forEach(function(sym) { _ptrs[sym] = 0; _last[sym] = null; });
    Object.keys(_fxSorted).forEach(function(pair) { _fxPtrs[pair] = 0; _fxLast[pair] = null; });

    // Brutto-Summe der Gewichte (|w|) als Normierung — bleibt positiv/stabil auch wenn
    // Short-Gewichte (negativ, z.B. Future-Hedge) dabei sind. portVal subtrahiert Shorts
    // ohnehin korrekt (Σ Kurs×w×fx), div skaliert nur die absolute Höhe.
    var totalShares = Object.keys(WEIGHTS).reduce(function(sum, sym) {
        return sum + Math.abs(WEIGHTS[sym] || 0);
    }, 0);
    var div = totalShares || 1;

    var result = [];
    dates.forEach(function(date) {
        advanceTo(date);
        var closeVal = portVal('close');
        var openVal  = portVal('open')  || closeVal;
        var highVal  = portVal('high')  || closeVal;
        var lowVal   = portVal('low')   || closeVal;
        // Sicherheitsnetz: high/low dürfen open/close nicht um >50% überschreiten
        // (verhindert Ausreißer durch fehlerhafte DB-Einträge)
        var maxRange = Math.max(openVal, closeVal) * 1.5;
        var minRange = Math.min(openVal, closeVal) * 0.5;
        if (highVal > maxRange) highVal = Math.max(openVal, closeVal);
        if (lowVal  < minRange) lowVal  = Math.min(openVal, closeVal);

        // Volumen nur für Tage mit echten Bars summieren (kein Forward-Fill bei Volumen)
        var vol = 0;
        Object.keys(WEIGHTS).forEach(function(sym) {
            var w = WEIGHTS[sym] || 0;
            if (w === 0) return;
            var bar = _last[sym];
            if (bar && bar.time === date && bar.volume && bar.close) {
                var fx = fxRate(_currencies[sym]);
                vol += bar.volume * bar.close * w * fx;
            }
        });

        result.push({
            time:   date,
            open:   parseFloat((openVal  / div).toFixed(2)),
            high:   parseFloat((highVal  / div).toFixed(2)),
            low:    parseFloat((lowVal   / div).toFixed(2)),
            close:  parseFloat((closeVal / div).toFixed(2)),
            volume: vol,
        });
    });
    return result;
}

// ╔══════════════════════════════════════════════════════════╗
// ║  4. STATS (Statuszeile)                                   ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Berechnet Statistiken für die Statuszeile.
 * Setzt DOM-Elemente — nur auf Desktop vorhanden.
 */
function computeStats(candles) {
    if (!candles || candles.length === 0) return;
    var last  = candles[candles.length - 1];
    var prev  = candles.length > 1 ? candles[candles.length - 2] : last;
    var first = candles[0];

    var setEl = function(id, val) {
        var el = document.getElementById(id);
        if (el) el.textContent = val;
    };
    var pct = function(a, b) { return b > 0 ? ((a/b - 1)*100).toFixed(2) + '%' : '-'; };
    var fmt = function(v) { return v ? v.toFixed(2) : '-'; };

    setEl('sv',  '$' + fmt(last.close));
    setEl('s1d', pct(last.close, prev.close));
    setEl('s1w', candles.length > 5  ? pct(last.close, candles[Math.max(0, candles.length-6)].close)  : '-');
    setEl('s1m', candles.length > 22 ? pct(last.close, candles[Math.max(0, candles.length-23)].close) : '-');
    setEl('s3m', candles.length > 66 ? pct(last.close, candles[Math.max(0, candles.length-67)].close) : '-');
    setEl('shi', '$' + fmt(Math.max.apply(null, candles.map(function(c){ return c.high; }))));
    setEl('slo', '$' + fmt(Math.min.apply(null, candles.map(function(c){ return c.low; }))));
    setEl('sct', String(Object.keys(WEIGHTS).filter(function(s){ return (WEIGHTS[s]||0) > 0; }).length));
}

// ╔══════════════════════════════════════════════════════════╗
// ║  5. PERFORMANCE-TABELLE                                   ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Berechnet Performance-Daten für einen Ticker.
 * @param {Array} data - [{time, close}]
 * @returns {Object} { price, d1, d5, d22, d66, ytd }
 */
function calcPerf(data) {
    if (!data || data.length < 2) return null;
    var last = data[data.length - 1];

    var get = function(n) {
        var idx = data.length - 1 - n;
        return idx >= 0 ? data[idx].close : null;
    };

    var pct = function(from) {
        if (from === null || from === undefined || from <= 0) return null;
        return ((last.close / from - 1) * 100).toFixed(2);
    };

    var year    = new Date().getFullYear().toString();
    var yearBar = data.find(function(d) { return d.time.startsWith(year); });

    return {
        price: last.close,
        d1:    pct(get(1)),
        d5:    pct(get(5)),
        d22:   pct(get(22)),
        d66:   pct(get(66)),
        ytd:   yearBar ? pct(yearBar.close) : null,
    };
}

/**
 * Baut perfData aus _dataMap auf.
 * Speichert in globaler Variable perfData.
 */
function buildPerfData() {
    perfData = {};
    Object.keys(WEIGHTS).forEach(function(sym) {
        var data = _dataMap[sym] || (currentView === sym ? allCandles : null);
        if (data && data.length > 0) {
            perfData[sym] = calcPerf(data);
        }
    });
}

/**
 * Rendert die Performance-Tabelle.
 * Schreibt in #perfBody und #perfFoot.
 */
function renderPerfTable() {
    var tbody = document.getElementById('perfBody');
    var foot  = document.getElementById('perfFoot');
    if (!tbody) return;

    buildPerfData();

    var sortVal = (document.getElementById('perfSort') || {}).value || 'alpha';

    var fmt = function(v) {
        if (v === null || v === undefined || v === 'n/a') return '<td style="color:var(--muted)">-</td>';
        var n = parseFloat(v);
        var color = n >= 0 ? '#2d8a4e' : '#c0392b';
        return '<td style="color:' + color + '">' + (n >= 0 ? '+' : '') + parseFloat(v).toFixed(2) + '%</td>';
    };

    // IBKR P&L-Hilfsfunktionen (per IBKR-Symbol und Yahoo-Symbol auffindbar)
    var ibkrMap = {};
    (ibkrPositions || []).forEach(function(p) {
        ibkrMap[p.symbol] = p;
        if (p.yahoo_symbol) ibkrMap[p.yahoo_symbol] = p;
        ibkrMap[ibkrPosYahoo(p)] = p;   // gemapptes Yahoo-Symbol (ISIN-Mapping)
    });

    var ibkrPnlPct = function(sym) {
        var pos = ibkrMap[sym];
        if (!pos || !(pos.cost_basis_price > 0)) return null;
        return ((pos.mark_price - pos.cost_basis_price) / pos.cost_basis_price * 100).toFixed(2);
    };

    // Währung→EUR aus IBKRs eigenen FX-Raten (fx_rate_to_base, Base=EUR).
    var ccyFx = {};
    (ibkrPositions || []).forEach(function(p) {
        if (p.currency && p.fx_rate_to_base) ccyFx[p.currency] = p.fx_rate_to_base;
    });
    function eurValue(cur, amount) {
        if (cur === 'EUR') return amount;
        if (cur === 'GBp' || cur === 'GBX') return ccyFx['GBP'] ? amount * ccyFx['GBP'] / 100 : null;
        return (cur in ccyFx) ? amount * ccyFx[cur] : null;
    }

    // IBKR Index-P&L (nur Ticker die im Basket UND in IBKR sind)
    var ibkrTotalCost = 0, ibkrTotalValue = 0;
    (ibkrPositions || []).forEach(function(p) {
        var sym = p.yahoo_symbol || p.symbol;
        if ((WEIGHTS[sym] || WEIGHTS[p.symbol] || 0) > 0) {
            var fx = p.fx_rate_to_base || 1;
            ibkrTotalCost  += (p.cost_basis_money || 0) * fx;
            ibkrTotalValue += (p.position_value   || 0) * fx;
        }
    });
    var idxIbkrPnl = ibkrTotalCost > 0
        ? ((ibkrTotalValue - ibkrTotalCost) / ibkrTotalCost * 100).toFixed(2) : null;

    // Sortierung
    var syms = Object.keys(perfData);
    var sortKey = { alpha: null, '1d': 'd1', '1w': 'd5', '1m': 'd22', '3m': 'd66', ytd: 'ytd', ibkr: '_ibkr' }[sortVal];
    if (sortKey === '_ibkr') {
        syms.sort(function(a, b) {
            return parseFloat(ibkrPnlPct(b) || 0) - parseFloat(ibkrPnlPct(a) || 0);
        });
    } else {
        syms.sort(function(a, b) {
            if (!sortKey) return a.localeCompare(b);
            return parseFloat(perfData[b][sortKey] || 0) - parseFloat(perfData[a][sortKey] || 0);
        });
    }

    // INDEX-Zeile
    var html = '';
    if (allCandles.length > 0) {
        var last    = allCandles[allCandles.length - 1];
        var get     = function(n) { return allCandles[Math.max(0, allCandles.length-1-n)].close || last.close; };
        var pct     = function(f) { return ((last.close / f - 1) * 100).toFixed(2); };
        var yearBar = allCandles.find(function(c) { return c.time.startsWith(new Date().getFullYear().toString()); });

        var cs = basketCurSymbol();
        html += '<tr style="background:var(--bg);border-bottom:2px solid var(--border);">'
            + '<td style="font-weight:700;color:var(--text);">&#9679; INDEX</td>'
            + '<td style="font-weight:700;">' + cs + last.close.toFixed(2) + '</td>'
            + '<td></td><td></td><td></td>'
            + fmt(idxIbkrPnl)
            + fmt(pct(get(1))) + fmt(pct(get(5))) + fmt(pct(get(22))) + fmt(pct(get(66)))
            + fmt(yearBar ? pct(yearBar.close) : null)
            + '</tr>';
    }

    // Ticker-Zeilen — Kurs/Position in Ticker-Währung, zusätzliche Spalte in EUR
    var totalValue = 0, totalPrevValue = 0;

    syms.forEach(function(sym) {
        var p = perfData[sym];
        if (!p) return;
        var anzahl   = WEIGHTS[sym] || 0;
        var tcs      = tickerCurSymbol(sym);
        var posValue = p.price * anzahl;                          // nativ (Ticker-Währung)
        var eurVal   = eurValue(tickerCurrencies[sym], posValue); // → EUR via IBKR-FX
        if (eurVal !== null) {
            totalValue     += eurVal;
            totalPrevValue += eurVal / (1 + parseFloat(p.d1 || 0) / 100);
        }

        html += '<tr>'
            + '<td style="font-weight:500">' + sym + '</td>'
            + '<td>' + tcs + p.price.toFixed(2) + '</td>'
            + '<td style="color:var(--muted)">' + anzahl + '</td>'
            + '<td>' + tcs + posValue.toFixed(0) + '</td>'
            + '<td style="font-weight:500">' + (eurVal !== null ? '€' + eurVal.toFixed(0) : '-') + '</td>'
            + fmt(ibkrPnlPct(sym))
            + fmt(p.d1) + fmt(p.d5) + fmt(p.d22) + fmt(p.d66) + fmt(p.ytd)
            + '</tr>';
    });

    tbody.innerHTML = html;

    // Summenzeile
    if (foot && totalValue > 0) {
        var totalChg  = ((totalValue - totalPrevValue) / totalPrevValue * 100).toFixed(2);
        var chgColor  = parseFloat(totalChg) >= 0 ? '#2d8a4e' : '#c0392b';
        var ibkrColor = idxIbkrPnl ? (parseFloat(idxIbkrPnl) >= 0 ? '#2d8a4e' : '#c0392b') : '';

        foot.innerHTML = '<tr style="border-top:2px solid var(--border);background:var(--bg);">'
            + '<td style="font-weight:700">TOTAL</td>'
            + '<td></td><td></td><td></td>'
            + '<td style="font-weight:700">&euro;' + totalValue.toFixed(0) + '</td>'
            + (idxIbkrPnl ? '<td style="font-weight:700;color:' + ibkrColor + '">' + (parseFloat(idxIbkrPnl)>=0?'+':'') + idxIbkrPnl + '%</td>' : '<td>-</td>')
            + '<td style="font-weight:700;color:' + chgColor + '">' + (parseFloat(totalChg)>=0?'+':'') + totalChg + '%</td>'
            + '<td colspan="4" style="color:var(--muted);font-size:10px;">' + syms.length + ' Pos.</td>'
            + '</tr>';
    }
}

// ╔══════════════════════════════════════════════════════════╗
// ║  6. APPLYPERIOD — Zentraler Renderer                     ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Zentraler Rendering-Einstiegspunkt.
 * Wird aufgerufen bei: Datenladen, Zeitraum-Wechsel, TF-Wechsel, Indikator-Toggle.
 *
 * Ablauf:
 *   1. Daten filtern & aggregieren
 *   2. Kerzen einfärben
 *   3. LogReg berechnen
 *   4. Desktop Chart rendern (via renderDesktopChart aus desktop.js)
 *   5. Performance-Tabelle aktualisieren
 *   6. Stats-Zeile aktualisieren
 */
function applyPeriod() {
    if (!allCandles.length) {
        // Leerer Basket — Chart und Tabellen explizit leeren
        _lastCandles = [];
        if (typeof renderDesktopChart === 'function') renderDesktopChart([], [], [], null);
        if (typeof renderWatchlist    === 'function') renderWatchlist();
        renderPerfTable();
        return;
    }

    // 1. Filtern
    var tf       = chartTF();
    var filtered = chartBasis();
    if (currentPeriod > 0 && tf === '1H') {
        var cutTs = Math.floor(Date.now() / 1000) - currentPeriod * 86400;
        filtered = filtered.filter(function(c) { return c.time >= cutTs; });
    } else if (currentPeriod > 0) {
        var cut = new Date();
        cut.setDate(cut.getDate() - currentPeriod);
        var cutStr = cut.toISOString().slice(0, 10);
        // Bei Wochen-/Monatskerzen bis zum Anfang der angeschnittenen Periode
        // zurückgehen. Sonst enthält die erste Kerze nur die Tage ab dem Schnitt
        // (z. B. Mi–Fr), sitzt aber auf dem Montag und sieht aus wie eine volle
        // Woche — mit falschem Open/High/Low. Fiel der Schnitt zufällig auf einen
        // Montag, stimmte es; daher trat der Fehler nur manchmal auf.
        cutStr = periodStartFor(cutStr, tf);
        filtered = filtered.filter(function(c) { return c.time >= cutStr; });
    }

    // 2. Aggregieren
    var agg    = aggregateCandles(filtered, tf);
    var volAgg = aggregateVolume(filtered, tf);

    // 3. Einfärben
    var colored = colorCandles(agg);
    _lastCandles = colored;

    // 4. LogReg berechnen — Zeitrahmen editierbar via #regPeriod Input
    var regResult = null;
    if (indicators.reg && agg.length >= 10) {
        var regPeriodEl = document.getElementById('regPeriod');
        var regN = regPeriodEl ? Math.max(5, parseInt(regPeriodEl.value, 10) || 12) : 12;
        var regCandles = agg.slice(-regN);
        if (regCandles.length < 10) regCandles = agg;
        var bpy = tf === '1W' ? 52 : tf === '1M' ? 12 : tf === '1H' ? kerzenJeJahr(regCandles) : 252;
        regResult = calcLogReg(regCandles, 2, bpy);
    }

    // 5. Desktop Chart rendern (desktop.js stellt renderDesktopChart bereit)
    if (typeof renderDesktopChart === 'function') {
        renderDesktopChart(colored, volAgg, agg, regResult);
    }

    // 6. Stats + Performance
    computeStats(allCandles);
    renderPerfTable();
}

// ╔══════════════════════════════════════════════════════════╗
// ║  7. ZEITRAUM & TIMEFRAME                                  ║
// ╚══════════════════════════════════════════════════════════╝

function setPeriod(days) {
    currentPeriod = days;
    applyPeriod();
    chartPrefsChanged();
}

async function setTF(tf) {
    currentTF = tf;
    // Stundenkerzen erst beim ersten Umschalten holen (nur Desktop, nur Einzelwerte)
    if (tf === '1H' && stundenMoeglich() && _stundenSym !== currentView) {
        var sym = currentView;
        if (typeof showLoading === 'function') showLoading('Lade Stundenkerzen ' + sym + '…');
        await loadStunden(sym);
        if (typeof hideLoading === 'function') hideLoading();
        if (currentView !== sym || currentTF !== tf) return;   // inzwischen gewechselt
    }
    // Der gewählte Zeitraum bleibt stehen. Früher sprang er beim Umschalten auf
    // Wochen-/Monatskerzen still auf „Alles" — aus 6 Monaten wurden plötzlich
    // sechs Jahre, und beim Zurückschalten auf Tageskerzen blieb es dabei.
    applyPeriod();
    loadDrawings(); // Anker auf neue TF-Bars snappen
    chartPrefsChanged();
}

/**
 * Tatsächlich gezeichneter Zeitrahmen. Stundenkerzen gibt es nur für Einzelwerte und
 * nur, wenn sie geladen sind — in der Index-Ansicht bleibt 1H
 * gewählt, gezeichnet werden aber Tageskerzen.
 */
function chartTF() {
    if (currentTF !== '1H') return currentTF;
    return (currentView !== 'index' && _stundenSym === currentView && _stundenKerzen.length) ? '1H' : '1D';
}

/** Kerzen, aus denen der Chart gerade gebaut wird: Stunden- oder Tageskerzen. */
function chartBasis() {
    return chartTF() === '1H' ? _stundenKerzen : allCandles;
}

/** Stundenkerzen gibt es nur auf dem Desktop (desktop.js setzt CHART_STUNDEN) und für Einzelwerte. */
function stundenMoeglich() {
    return typeof CHART_STUNDEN !== 'undefined' && CHART_STUNDEN && currentView !== 'index';
}

/** Kerzen je Jahr aus den Daten selbst — für die Jahresrendite der LogReg auf Stundenbasis. */
function kerzenJeJahr(kerzen) {
    if (!kerzen || kerzen.length < 2) return 252 * 16;
    var jahre = (kerzen[kerzen.length - 1].time - kerzen[0].time) / (365.25 * 86400);
    return jahre > 0.02 ? kerzen.length / jahre : 252 * 16;
}

// ── Zeitzonen ─────────────────────────────────────────────────────────────────
var _tzFormate = {}, _tzVersatzCache = {};

/** Ortszeit minus UTC in Sekunden, für eine Zeitzone zu einem Zeitpunkt (UTC-Sekunden). */
function tzVersatz(tz, t) {
    var schl = tz + '|' + Math.floor(t / 3600);   // Sommerzeit wechselt nur zur vollen Stunde
    if (_tzVersatzCache[schl] !== undefined) return _tzVersatzCache[schl];
    if (!(tz in _tzFormate)) {
        try {
            _tzFormate[tz] = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23',
                year: 'numeric', month: 'numeric', day: 'numeric',
                hour: 'numeric', minute: 'numeric', second: 'numeric' });
        } catch (e) { _tzFormate[tz] = null; }
    }
    var v = 0, f = _tzFormate[tz];
    if (f) {
        var p = {};
        f.formatToParts(new Date(t * 1000)).forEach(function(x) { p[x.type] = x.value; });
        v = Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second) / 1000 - t;
    }
    return (_tzVersatzCache[schl] = v);
}

/** Zeitwert der Chartachse als Text: Datum, bei Stundenkerzen mit Uhrzeit (Börsenzeit). */
function chartZeitText(t) {
    if (typeof t !== 'number') return chartTimeToStr(t) || '';
    var iso = new Date(t * 1000).toISOString();
    return iso.slice(0, 10) + ' ' + iso.slice(11, 16);
}

var SITZUNG_NAME = { 1: 'Vorbörse', 2: 'Nachbörse', 3: 'außerhalb der Sitzungen' };

/**
 * Stundenkerzen eines Tickers vom Server. Der Server lädt bei Yahoo nach, wenn sein
 * Stand älter als 15 Minuten ist, und nimmt den Wert in die tägliche Sammlung auf.
 */
async function fetchStunden(sym) {
    var r = await fetch('/api/stunden/' + encodeURIComponent(sym), { cache: 'no-store' });
    var d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.error || ('HTTP ' + r.status));
    if (d.fehler) logIt(2, 'Kurse', sym + ': Stundenkerzen nicht aktualisiert — ' + d.fehler);
    var tz = d.tz || 'America/New_York';
    return (d.kerzen || []).map(function(k) {
        return { time: k[0] + tzVersatz(tz, k[0]), open: k[1], high: k[2], low: k[3], close: k[4],
                 volume: k[5] || 0, s: k[6] };
    });
}

/**
 * Lädt die Stundenkerzen des Tickers in _stundenKerzen (Fehler → leer, Chart bleibt bei Tagen).
 * Nur die jüngste Anfrage schreibt: Beim schnellen Durchklicken überschrieb sonst eine
 * späte Antwort für den vorigen Wert die des aktuellen.
 */
var _stundenReq = 0;
async function loadStunden(sym) {
    var req  = ++_stundenReq;
    var done = logTimer(4, 'Chart', sym + ': Stundenkerzen laden');
    var kerzen = [];
    try {
        kerzen = await fetchStunden(sym);
        done(kerzen.length + ' Kerzen');
    } catch (e) {
        logIt(1, 'Chart', sym + ': Stundenkerzen nicht abrufbar — ' + e.message);
        done('Fehler');
    }
    if (req !== _stundenReq) return;
    var tage = {};
    kerzen.forEach(function(c) {
        var tag = chartTimeToStr(c.time), bisher = tage[tag];
        // die erste Kerze der regulären Sitzung; gibt es keine, die erste des Tages
        if (!bisher || (c.s === 0 && bisher.s !== 0)) tage[tag] = c;
    });
    _stundenKerzen = kerzen;
    _stundenTag    = tage;
    _stundenSym    = sym;
}

/** Zeitpunkt der Stundenkerze, auf die ein Datum ('YYYY-MM-DD') fällt — oder null. */
function stundeFuerDatum(datum) {
    var k = _stundenTag[String(datum).slice(0, 10)];
    return k ? k.time : null;
}

/**
 * Blendet eine Chart-Serie aus UND leert sie.
 *
 * Nur `visible: false` reicht nicht: LightweightCharts baut die Zeitachse aus den
 * Zeitpunkten ALLER Serien, auch der versteckten. War z. B. MA200 im Tageschart
 * an und wurde dann abgeschaltet, behielt die Serie ihre Tageswerte — nach dem
 * Wechsel auf Wochenkerzen lagen zwischen zwei Wochenkerzen fünf leere Tagesplätze,
 * die Kerzen standen im hinteren Teil weit auseinander und Linien knickten ab.
 */
function hideSeries(s) {
    if (!s) return;
    s.applyOptions({ visible: false });
    try { s.setData([]); } catch(e) {}
}

/**
 * Zeitwert einer Chart-Achse als 'YYYY-MM-DD'. LightweightCharts gibt je nach
 * Datenformat einen String, einen Unix-Zeitstempel oder ein BusinessDay-Objekt
 * zurück — wir füttern Strings, nehmen aber alle drei entgegen.
 */
// ── Chart-Farben (Volumen + Volumenprofil) ────────────────────────────────────
// Werden in `appearance` pro Benutzer gespeichert (config.json), damit sie auf
// allen Geräten gelten. Die Vorgaben sind kräftiger als die früher fest
// verdrahteten 0,4 — auf hellem Grund war davon kaum etwas zu sehen.
var CHART_COLOR_DEFAULTS = {
    volUp:     '#2d8a4e',   // Volumen an steigenden Tagen
    volDown:   '#c0392b',   // Volumen an fallenden Tagen
    volAlpha:  0.55,
    vrvpBar:   '#c0392b',   // Zeilen des Volumenprofils
    vrvpPoc:   '#27ae60',   // Zeile mit dem meisten Volumen (Point of Control)
    vrvpAlpha: 0.6,
};

function hexToRgba(hex, alpha) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return 'rgba(120,120,120,' + alpha + ')';
    var n = parseInt(m[1], 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
}

/** Eingestellter Wert oder Vorgabe — roh, ohne Deckkraft. */
function chartColorValue(key) {
    var a = appearance || {};
    var v = a[key];
    if (key.slice(-5) === 'Alpha') return (v == null || isNaN(v)) ? CHART_COLOR_DEFAULTS[key] : Number(v);
    return /^#[0-9a-f]{6}$/i.test(String(v || '')) ? v : CHART_COLOR_DEFAULTS[key];
}

/** Fertige rgba-Farbe für den Chart: Farbe aus `key`, Deckkraft aus `alphaKey`. */
function chartColor(key, alphaKey) {
    return hexToRgba(chartColorValue(key), chartColorValue(alphaKey));
}

function chartTimeToStr(t) {
    if (t == null) return null;
    if (typeof t === 'string') return t.slice(0, 10);
    if (typeof t === 'number') return new Date(t * 1000).toISOString().slice(0, 10);
    if (t.year) {
        var p = function(n) { return (n < 10 ? '0' : '') + n; };
        return t.year + '-' + p(t.month) + '-' + p(t.day);
    }
    return null;
}

function togInd(name) {
    indicators[name] = !indicators[name];
    if (typeof syncIndikatorKnoepfe === 'function') syncIndikatorKnoepfe();
    applyPeriod();
    chartPrefsChanged();
}

function togLog() {
    logScale = !logScale;
    applyPeriod();
    chartPrefsChanged();
}

// ╔══════════════════════════════════════════════════════════╗
// ║  8. API-CALLS                                             ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Lädt Konfiguration (Baskets) vom Server.
 */
async function loadConfig() {
    try {
        var r   = await fetch('/api/config');
        var cfg = await r.json();
        baskets       = cfg.baskets       || {};
        currentBasket = cfg.currentBasket || '';
        screenerAutoStand   = cfg.screenerAutoStand || 0;
        screenerAutoLetzter = cfg.screenerAutoLetzter || null;
        // Aussehen wiederherstellen und anwenden
        appearance    = Object.assign(appearance, cfg.appearance || {});
        if (typeof applyAppearance === 'function') applyAppearance();
        // Layout merken (sonst ginge der Stand beim nächsten Speichern
        // verloren) und, wenn vorhanden, anwenden.
        if (cfg.layout) _layout = cfg.layout;
        if (typeof loadLayout === 'function') loadLayout();

        // Erster Basket als Default
        if (!currentBasket || !baskets[currentBasket]) {
            var keys = Object.keys(baskets);
            currentBasket = keys.length > 0 ? keys[0] : '';
        }

        // Ohne Basket ist die App nicht bedienbar — also einen anlegen, wenn
        // keiner kam. Aber NUR im Speicher, NIEMALS zurückspeichern.
        //
        // Vorher stand hier ein `await saveBasketsToServer()`. Kam die Config
        // aus irgendeinem Grund einmal leer an — der Server schaute in ein
        // frisches Benutzerverzeichnis, ein Netzfehler, was auch immer —, dann
        // schrieb die Oberfläche diesen leeren Stand ungefragt fest und die
        // echten Baskets waren überschrieben. Genau das ist am 2026-09-14
        // passiert. Ein Notbasket im Speicher kostet nichts: er entsteht bei
        // jedem Laden neu und wird erst mit dem nächsten bewussten Speichern
        // dauerhaft.
        if (Object.keys(baskets).length === 0) {
            var id = 'basket_' + Date.now();
            baskets[id] = { name: 'Mein Portfolio', weights: {}, period: 180, tf: '1D', indicators: { ma50: false, ma200: false, reg: false }, logScale: false };
            currentBasket = id;
            logIt(2, 'Config', 'Keine Portfolios vom Server — Notbasket angelegt, '
                  + 'NICHT gespeichert. Falls du welche hattest: nichts speichern, erst prüfen.');
        }

        chartPrefsLoad();   // vor loadBasketState: setzt Zeitraum, TF und Indikatoren
        loadBasketState();
        if (typeof syncUIState === 'function') syncUIState();   // Knöpfe auf den geladenen Stand
        if (typeof renderBasketSelect === 'function') renderBasketSelect();
        logIt(3, 'Config', 'Geladen: ' + Object.keys(baskets).length + ' Portfolios, aktiv „'
            + ((baskets[currentBasket] || {}).name || currentBasket) + '"');
    } catch (e) {
        logIt(1, 'Config', 'Laden fehlgeschlagen: ' + e.message);
    }
}

/**
 * Speichert Konfiguration auf Server (atomar via main.py).
 */
async function saveBasketsToServer(quelle) {
    try {
        // quelle='screener': der Screener schreibt seine Baskets selbst neu.
        // Der Server protokolliert dann nicht, was dabei aus einem Basket
        // verschwindet — das wären keine Absagen des Benutzers, sondern Werte,
        // die diesmal einfach kein Treffer mehr waren.
        var url = '/api/config' + (quelle ? '?quelle=' + encodeURIComponent(quelle) : '');
        var r = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ baskets: baskets, currentBasket: currentBasket, appearance: appearance,
                                   layout: _layout || {}, screenerAutoStand: screenerAutoStand })
        });
        // Aus einem Screener-Basket entfernte Werte wandern serverseitig auf die
        // Blacklist. Ins Protokoll, damit das nicht unsichtbar passiert.
        var res = await r.json();
        // Der Server lehnt ab, wenn ein vorhandener Bestand an Portfolios durch
        // nichts ersetzt werden soll. Das muss laut sein — sonst denkt man,
        // gespeichert zu haben, und merkt den Verlust erst Tage später.
        if (res && res.ok === false) {
            logIt(1, 'Config', res.error || 'Speichern abgelehnt');
            if (typeof alert === 'function' && res.abgelehnt) {
                console.error('[Config] ' + res.error);
            }
            return res;
        }
        // Der Server hat Treffer eines automatischen Screenings eingemischt, die
        // dieser Tab noch nicht kannte — neu laden, sonst fehlen sie hier weiter
        // und wären beim nächsten Speichern wieder ein Fall fürs Einmischen.
        if (res && res.nachgeladen) {
            logIt(3, 'Screener', res.nachgeladen + ' Ticker aus dem automatischen Screening nachgeladen');
            await loadConfig();
            if (typeof switchBasket === 'function' && baskets[currentBasket]) {
                WEIGHTS = Object.assign({}, baskets[currentBasket].weights || {});
                await switchBasket(currentBasket);
            }
        }
        var gesperrt = (res && res.blacklisted) || [];
        if (gesperrt.length && typeof logIt === 'function') {
            logIt(3, 'Screener', gesperrt.length + ' aussortiert und gesperrt: ' + gesperrt.join(', '));
        }
        return res;
    } catch (e) {
        console.warn('saveBasketsToServer failed:', e);
    }
}

/**
 * Speichert alles — wird vom Speichern-Button aufgerufen.
 */
async function saveAll(btn) {
    if (btn) { btn.textContent = '...'; btn.disabled = true; }
    try {
        saveCurrentBasketState();
        await saveBasketsToServer();
        if (btn) { btn.textContent = '✓ Gespeichert'; btn.style.background = '#2d8a4e'; }
    } catch (e) {
        if (btn) { btn.textContent = '✗ Fehler'; btn.style.background = '#c0392b'; }
        console.error('saveAll failed:', e);
    } finally {
        setTimeout(function() {
            if (btn) {
                btn.textContent = '✓ Speichern';
                btn.disabled = false;
                btn.style.background = '#2d8a4e';
            }
        }, 2000);
    }
}

/**
 * Lädt alle Ticker aus der DB.
 */
async function loadDbTickers() {
    try {
        var r    = await fetch('/api/prices/status/all');
        var data = await r.json();
        TICKERS  = Object.keys(data);
        _volumeData = []; // Reset
        logIt(3, 'DB', TICKERS.length + ' Ticker mit Kursdaten in der Datenbank');
        // Bei hohem Detailgrad: welcher Ticker hängt auf welchem Stand fest?
        if (logLevel >= 9) {
            TICKERS.forEach(function(t) {
                logIt(9, 'DB', t + ': bis ' + data[t].last + ' (' + data[t].count + ' Tage)');
            });
        }
    } catch (e) {
        logIt(1, 'DB', 'Ticker-Status konnte nicht geladen werden: ' + e.message);
    }
}

/**
 * Ermittelt die Wechselkurs-Paare, die die Baskets zum Umrechnen auf ihre
 * Basiswährung brauchen (z.B. GBPUSD=X für eine Londoner Aktie im USD-Basket).
 *
 * Die Währung je Ticker kennt nur der Server (Tabelle ticker_currency, gefüllt
 * beim Kurs-Update) — ein frisch angelegter Ticker liefert sein Paar deshalb
 * erst beim nächsten Durchlauf nach. Das ist selbstheilend und billiger, als
 * die Währung hier im Frontend zu spiegeln.
 */
async function neededFxPairs(tickers) {
    var curr;
    try {
        var r = await fetch('/api/prices/currencies?tickers=' + encodeURIComponent(tickers.join(',')));
        curr = await r.json();
    } catch (e) {
        logIt(2, 'Kurse', 'Währungen nicht abrufbar — Wechselkurse bleiben auf altem Stand: ' + e.message);
        return [];
    }
    var pairs = new Set();
    Object.values(baskets).forEach(function(b) {
        var base = b.baseCurrency || 'USD';
        Object.keys(b.weights || {}).forEach(function(s) {
            if ((b.weights[s] || 0) === 0) return;
            var c = curr[s] || curr[s.toUpperCase()];
            if (!c) return;
            if (c === 'GBp') c = 'GBP';   // Pence notiert, Kurs kommt über GBP
            if (c === base) return;
            pairs.add(c + base + '=X');
        });
    });
    return Array.from(pairs);
}

/**
 * Aktualisiert alle Ticker-Preise via Yahoo Finance.
 */
async function updateAllPrices() {
    var _allT = new Set();
    Object.values(baskets).forEach(function(b) {
        Object.keys(b.weights || {}).forEach(function(s) { if ((b.weights[s] || 0) !== 0) _allT.add(s); });
    });
    var tickers = Array.from(_allT);
    if (tickers.length === 0) {
        logIt(2, 'Kurse', 'Kein Ticker mit Gewicht ≠ 0 — nichts zu aktualisieren');
        return { ok: true, requested: 0, updated: 0, failed: {} };
    }
    logIt(6, 'Kurse', 'Yahoo-Update für ' + tickers.length + ' Ticker: ' + tickers.join(', '));

    // Wechselkurs-Paare mit aktualisieren: loadIndexData() holt sie nur aus der
    // Datenbank. Fehlt das Paar dort, bleibt die Fremdwährungs-Position still
    // unkonvertiert im Index stehen — hier ist die einzige Stelle, die es füllt.
    var fxPairs = await neededFxPairs(tickers);
    if (fxPairs.length) logIt(6, 'Kurse', 'Wechselkurse mit aktualisieren: ' + fxPairs.join(', '));
    var all = tickers.concat(fxPairs);

    try {
        var r = await fetch('/api/prices/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tickers: all })
        });
        var data = await r.json();

        if (r.status === 429) {
            logIt(2, 'Kurse', 'Rate-Limit — noch ' + (data.retry_after || 60) + ' s bis zum nächsten Update');
            return { ok: false, rateLimited: true, retryAfter: data.retry_after || 60,
                     requested: all.length, updated: 0, failed: {} };
        }
        var failed = data.failed || {};
        var nFailed = Object.keys(failed).length;
        if (nFailed) {
            logIt(1, 'Kurse', nFailed + ' von ' + all.length + ' Tickern fehlgeschlagen');
            Object.keys(failed).forEach(function(t) { logIt(2, 'Kurse', t + ': ' + failed[t]); });
        } else {
            logIt(3, 'Kurse', 'Alle ' + all.length + ' Ticker aktualisiert');
        }
        return {
            ok: !!data.ok, requested: all.length,
            updated: data.updated != null ? data.updated : all.length - nFailed,
            failed: failed
        };
    } catch (e) {
        logIt(1, 'Kurse', 'Update-Aufruf fehlgeschlagen: ' + e.message);
        return { ok: false, requested: all.length, updated: 0,
                 failed: {}, transport: e.message };
    }
}

/**
 * Refresh-Button-Handler: sperrt den Button während Update + Laden,
 * verhindert Doppelklick und Race Conditions durch parallele loadData-Aufrufe.
 */
async function doRefresh() {
    var btn = document.getElementById('refreshBtn');
    if (btn && btn.disabled) return;
    var origText = btn ? btn.textContent : '';
    if (btn) {
        btn.disabled = true;
        btn.style.opacity = '0.55';
        btn.textContent = '⟳ Laden…';
    }
    var done = logTimer(4, 'Refresh', 'Kurse aktualisieren + neu laden');
    try {
        var res = await updateAllPrices();
        await loadData();
        setRefreshStatus(res);
        done(res.ok ? res.updated + ' Ticker' : 'mit Fehlern');
        return res;
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.style.opacity = '';
            btn.textContent = origText;
        }
    }
}

/**
 * Schreibt das Ergebnis eines Refresh sichtbar in die Fußzeile (#lastUpdate).
 * Vorher stand dort dauerhaft „Noch nicht geladen" — ein fehlgeschlagenes oder
 * durch das Rate-Limit abgewiesenes Update war von einem erfolgreichen nicht
 * zu unterscheiden.
 */
function setRefreshStatus(res) {
    var el = document.getElementById('lastUpdate');
    if (!el) return;
    var now = new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    if (res.rateLimited) {
        el.textContent = '⏳ ' + now + ' — Rate-Limit, Kurse unverändert (noch ' + res.retryAfter + ' s)';
        el.style.color = '#d08a1e';
        return;
    }
    if (res.transport) {
        el.textContent = '✕ ' + now + ' — Server nicht erreichbar: ' + res.transport;
        el.style.color = 'var(--red)';
        return;
    }
    var failedSyms = Object.keys(res.failed || {});
    if (failedSyms.length) {
        el.textContent = '⚠ ' + now + ' — ' + res.updated + '/' + res.requested
            + ' aktualisiert, fehlgeschlagen: ' + failedSyms.slice(0, 6).join(', ')
            + (failedSyms.length > 6 ? ' …' : '') + ' (Details im Protokoll)';
        el.style.color = 'var(--red)';
        return;
    }
    el.textContent = '✓ ' + now + ' — ' + res.updated + ' Ticker aktualisiert';
    el.style.color = '';
}

/**
 * Lädt Kursdaten für einen einzelnen Ticker.
 */
async function fetchTicker(sym, ensure) {
    try {
        // ensure=true: der Server holt fehlende/veraltete Tage vorher bei Yahoo
        // (gedrosselt auf 1 Abruf pro Ticker und Minute). Sonst nur Datenbank.
        var url  = ensure ? '/api/prices/ensure/' + encodeURIComponent(sym)
                          : '/api/prices/' + sym;
        var r    = await fetch(url, { cache: 'no-store' });
        var data = await r.json();
        if (!Array.isArray(data)) throw new Error('Unerwartete Antwort für ' + sym);
        if (!data.length) logIt(2, 'Kurse', sym + (ensure ? ': auch bei Yahoo keine Kursdaten'
                                                         : ': keine Kursdaten in der Datenbank'));
        else logIt(7, 'Kurse', sym + ': ' + data.length + ' Tage, letzter ' + data[data.length - 1].date);
        return data.map(function(d) {
            return {
                time:   d.date,
                open:   d.open,
                high:   d.high,
                low:    d.low,
                close:  d.close,
                volume: d.volume || 0,
            };
        }).filter(function(d) {
            var day = new Date(d.time + 'T12:00:00Z').getUTCDay();
            return day !== 0 && day !== 6;
        });
    } catch (e) {
        logIt(1, 'Kurse', sym + ': Abruf fehlgeschlagen — ' + e.message);
        return [];
    }
}

/**
 * Lädt Index-Daten: alle Ticker parallel, dann Index berechnen.
 */
async function loadIndexData() {
    var req = _loadSeq;
    if (typeof showLoading === 'function') showLoading('Lade Index...');
    var done = logTimer(4, 'Index', 'Indexdaten laden');
    try {
        var syms = Object.keys(WEIGHTS).filter(function(s) { return (WEIGHTS[s] || 0) !== 0; });
        if (syms.length === 0) {
            allCandles = []; _lastCandles = []; _dataMap = {}; _fxDataMap = {}; tickerCurrencies = {};
            if (typeof renderDesktopChart === 'function') renderDesktopChart([], [], [], null);
            if (typeof renderWatchlist    === 'function') renderWatchlist();
            renderPerfTable();
            if (typeof hideLoading === 'function') hideLoading();
            logIt(2, 'Index', 'Portfolio ohne Positionen — nichts zu zeichnen');
            done();
            return;
        }

        // Alle Ticker parallel laden
        logIt(6, 'Index', syms.length + ' Ticker aus der Datenbank abrufen');
        var results = await Promise.all(syms.map(function(sym) {
            return fetchTicker(sym).then(function(data) {
                return { sym: sym, data: data };
            });
        }));

        results.forEach(function(r) { _dataMap[r.sym] = r.data; });
        var leer = results.filter(function(r) { return !r.data.length; }).map(function(r) { return r.sym; });
        if (leer.length) logIt(2, 'Index', 'Ohne Kursdaten: ' + leer.join(', '));

        // Währungen laden und FX-Paare bei Bedarf nachladen
        try {
            var currResp = await fetch('/api/prices/currencies?tickers=' + syms.join(','));
            tickerCurrencies = await currResp.json();
        } catch(e) {
            tickerCurrencies = {};
            logIt(2, 'Index', 'Währungen nicht abrufbar — rechne ohne Umrechnung: ' + e.message);
        }

        var basket   = baskets[currentBasket] || {};
        var baseCur  = basket.baseCurrency || 'USD';
        var fxNeeded = {};
        syms.forEach(function(s) {
            var c = tickerCurrencies[s];
            if (c && c !== baseCur) {
                var pair = (c === 'GBp' ? 'GBP' : c) + baseCur + '=X';
                fxNeeded[pair] = true;
            }
        });
        _fxDataMap = {};
        var fxPairs = Object.keys(fxNeeded);
        if (fxPairs.length > 0) {
            var fxResults = await Promise.all(fxPairs.map(function(fx) {
                return fetchTicker(fx).then(function(data) { return { sym: fx, data: data }; });
            }));
            fxResults.forEach(function(r) { if (r.data && r.data.length) _fxDataMap[r.sym] = r.data; });
            logIt(5, 'Index', 'Wechselkurse nach ' + baseCur + ': ' + fxPairs.join(', '));

            // Paar noch nie geholt (neuer Ticker in fremder Währung, oder das Paar
            // stand nie in einem Basket): einmal direkt bei Yahoo nachziehen. Ohne
            // das bliebe die Position bis zum nächsten Refresh unkonvertiert im
            // Index stehen — der Fehler war im Protokoll sichtbar, im Chart nicht.
            var fxFehlt = fxPairs.filter(function(p) { return !_fxDataMap[p]; });
            if (fxFehlt.length) {
                logIt(5, 'Index', 'Wechselkurs fehlt in der Datenbank, hole nach: ' + fxFehlt.join(', '));
                var fxNach = await Promise.all(fxFehlt.map(function(fx) {
                    return fetchTicker(fx, true).then(function(data) { return { sym: fx, data: data }; });
                }));
                fxNach.forEach(function(r) { if (r.data && r.data.length) _fxDataMap[r.sym] = r.data; });
            }
            var fxLeer = fxPairs.filter(function(p) { return !_fxDataMap[p]; });
            if (fxLeer.length) logIt(2, 'Index', 'Ohne Wechselkurs (Positionen bleiben in Fremdwährung): ' + fxLeer.join(', '));
        }

        if (req !== _loadSeq) { done('verworfen, inzwischen gewechselt'); return; }

        // Index aufbauen (mit optionaler Währungskonvertierung)
        allCandles  = buildIndex(_dataMap, tickerCurrencies, baseCur, _fxDataMap);
        _volumeData = allCandles.map(function(c) { return { time: c.time, volume: c.volume }; });

        if (allCandles.length === 0) {
            if (typeof hideLoading === 'function') hideLoading();
            logIt(1, 'Index', 'Indexreihe ist leer — kein Ticker lieferte verwertbare Kurse');
            done();
            return;
        }

        applyPeriod();
        if (typeof renderWatchlist === 'function') renderWatchlist();
        if (typeof hideLoading === 'function') hideLoading();
        done(allCandles.length + ' Tage, Basis ' + baseCur);
    } catch (e) {
        logIt(1, 'Index', 'Laden fehlgeschlagen: ' + e.message);
        if (typeof hideLoading === 'function') hideLoading();
        done('Fehler');
    }
}

/**
 * Lädt Daten für einen einzelnen Ticker.
 */
async function loadTickerData(sym) {
    var req = _loadSeq;
    if (typeof showLoading === 'function') showLoading('Lade ' + sym + '...');
    var done = logTimer(4, 'Chart', sym + ' laden');
    try {
        // ensure=true: der Ticker in der Einzelansicht wird beim Öffnen nachgezogen.
        // Vorher kam er nur aus der Datenbank — steht er in keinem Basket mit
        // Gewicht ≠ 0, fasst ihn "Kurse aktualisieren" nie an, und man sah beliebig
        // alte Kurse und ein während des Handels eingefrorenes Teilvolumen.
        // Der Server drosselt selbst auf einen Yahoo-Abruf je Ticker und Minute.
        var stunden = currentTF === '1H' && stundenMoeglich();
        var data    = (await Promise.all([fetchTicker(sym, true), stunden ? loadStunden(sym) : null]))[0];
        if (req !== _loadSeq) { done('verworfen, inzwischen gewechselt'); return; }
        _dataMap[sym] = data;   // auch in _dataMap speichern für buildPerfData()
        allCandles  = data;
        _volumeData = data.map(function(c) { return { time: c.time, volume: c.volume }; });
        applyPeriod();
        if (typeof hideLoading === 'function') hideLoading();
        done(data.length + ' Tage');
    } catch (e) {
        logIt(1, 'Chart', sym + ' laden fehlgeschlagen: ' + e.message);
        if (typeof hideLoading === 'function') hideLoading();
        done('Fehler');
    }
}

/**
 * Lädt Daten je nach aktuellem View (Index oder Ticker).
 */
/**
 * _loadSeq: Zähler je Ladevorgang. Wer nach dem Laden nicht mehr der neueste ist,
 * zeichnet nicht. Ohne das überholte beim schnellen Durchklicken eine langsame
 * Antwort die schnellere: der Chart zeigte den vorher geklickten Ticker und
 * verbrauchte dabei das Einpassen, das für den aktuellen gedacht war.
 *
 * _fitOnLoad: nach einem Wechsel von Ticker oder Basket den Chart wie mit „Fit"
 * auf den gewählten Zeitraum einpassen. Timeframe und Zeitraum sind global und
 * bleiben ohnehin stehen; ein vorher gezoomter oder verschobener Ausschnitt wird
 * bewusst NICHT mitgenommen.
 */
var _loadSeq   = 0;
var _fitOnLoad = false;

async function loadData() {
    _loadSeq++;
    if (currentView === 'index' && !basketShowIndex()) {
        currentView = Object.keys(WEIGHTS)[0] || 'index';
    }
    if (currentView === 'index') {
        await loadIndexData();
    } else {
        await loadTickerData(currentView);
    }
    if (typeof updateChartMeta === 'function') updateChartMeta();
}

/**
 * Wechselt zwischen Index und Ticker-View.
 */
function switchView(view) {
    logIt(4, 'Ansicht', 'Wechsel ' + currentView + ' → ' + view);
    _fitOnLoad  = true;
    currentView = view;
    allCandles  = [];
    _lastCandles = [];
    drawings    = [];   // sofort leeren, damit redrawAll() während loadData keine alten Drawings zeigt
    loadData().then(function() {
        if (typeof renderWatchlist === 'function') renderWatchlist();
        loadDrawings();
    });
}

// ╔══════════════════════════════════════════════════════════╗
// ║  9. BASKET-VERWALTUNG                                     ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Hilfsfunktionen für die Config-Derived-Values.
 * Wird aufgerufen wenn WEIGHTS sich ändert.
 */
function updateDerivedConfig() {
    // Kann von desktop.js erweitert werden
}

/**
 * Speichert den aktuellen Basket-Zustand in der JS-Variable.
 * Noch NICHT auf dem Server — dafür saveAll() aufrufen.
 */
function saveCurrentBasketState() {
    chartPrefsCollect();   // Chart-Einstellungen gelten benutzerweit, nicht je Basket
    if (!baskets[currentBasket]) return;
    baskets[currentBasket].weights = Object.assign({}, WEIGHTS);
}

// ── Chart-Einstellungen (pro Benutzer) ────────────────────────────────────────
// Zeitraum, Kerzengröße, Indikatoren und die Chart-Schalter hingen früher am
// Basket. Beim Wechsel zwischen Baskets sprang damit alles auf den Stand des
// neuen zurück — einmal eingeschaltetes LogReg war weg. Jetzt stehen sie in
// `appearance.chart` und gelten für alle Charts, bis sie geändert werden.
// Gespeichert wird wie bisher mit „✓ Speichern" (saveAll → saveCurrentBasketState).

/** Aktuellen Stand in appearance.chart schreiben (nicht auf den Server). */
function chartPrefsCollect() {
    if (!appearance) appearance = {};
    var c = appearance.chart = appearance.chart || {};
    c.period     = currentPeriod;
    c.tf         = currentTF;
    c.logScale   = logScale;
    c.indicators = Object.assign({}, indicators);
    c.mas        = gdListe();
    c.volMa      = volMaEinstellung();
    var rpEl = document.getElementById('regPeriod');
    if (rpEl) c.regPeriod = parseInt(rpEl.value, 10) || 12;
    // Nur gesetzt, wenn desktop.js geladen ist — sonst bleiben die Werte
    // unangetastet stehen, statt beim Speichern aus der Config zu fallen.
    if (typeof _showTradeMarkers !== 'undefined') c.tradeMarkers = !!_showTradeMarkers;
    if (typeof _showEarnings     !== 'undefined') c.earnings     = !!_showEarnings;
    if (typeof _showSectorEtf    !== 'undefined') c.sectorEtf    = !!_showSectorEtf;
    if (typeof _vrvpEnabled      !== 'undefined') c.vrvp         = !!_vrvpEnabled;
    if (typeof _showAutoLines    !== 'undefined') c.autoLines    = !!_showAutoLines;
    return c;
}

/**
 * Chart-Einstellung geändert: einsammeln und kurz darauf speichern. Sie sind
 * Vorlieben des Benutzers und keine Bearbeitung eines Baskets — dafür soll
 * niemand den Speichern-Knopf suchen müssen.
 */
function chartPrefsChanged() {
    chartPrefsCollect();
    saveAppearanceSoon();
}

var _appearanceTimer = null;

/** Sammelt schnelle Klickfolgen zu einem Schreibvorgang zusammen. */
function saveAppearanceSoon() {
    clearTimeout(_appearanceTimer);
    _appearanceTimer = setTimeout(saveAppearanceToServer, 700);
}

/**
 * Schreibt NUR den appearance-Abschnitt (eigener Endpunkt). Über /api/config
 * ginge die ganze Config raus — samt Gewichten, die gerade nur ausprobiert und
 * noch nicht gespeichert sind.
 */
async function saveAppearanceToServer() {
    clearTimeout(_appearanceTimer);
    try {
        var r = await fetch('/api/appearance', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ appearance: appearance || {} })
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        logIt(7, 'Chart', 'Einstellungen gespeichert');
    } catch (e) {
        logIt(1, 'Chart', 'Einstellungen speichern fehlgeschlagen: ' + e.message);
    }
}

/** Gespeicherten Stand in die globalen Variablen laden (beim Start, einmal). */
function chartPrefsLoad() {
    if (!appearance) appearance = {};
    var c = appearance.chart;
    if (!c) {
        // Übergang von der alten Ablage: den Stand des zuletzt aktiven Baskets
        // übernehmen, damit die gewohnte Einstellung nicht verloren geht.
        var b = baskets[currentBasket] || {};
        c = appearance.chart = {
            period:     b.period !== undefined ? b.period : currentPeriod,
            tf:         b.tf || currentTF,
            logScale:   !!b.logScale,
            indicators: Object.assign({}, indicators, b.indicators || {}),
            regPeriod:  b.regPeriod || 12,
            sectorEtf:  !!b.showSectorEtf,
        };
        logIt(5, 'Chart', 'Chart-Einstellungen aus dem Basket übernommen — sie gelten ab jetzt für alle');
    }
    if (c.period !== undefined) currentPeriod = c.period;
    if (c.tf)                   currentTF     = c.tf;
    if (c.logScale !== undefined) logScale    = !!c.logScale;
    if (c.indicators)           indicators    = Object.assign({}, indicators, c.indicators);
    var rpEl = document.getElementById('regPeriod');
    if (rpEl && c.regPeriod)    rpEl.value    = c.regPeriod;
    if (typeof _showTradeMarkers !== 'undefined' && c.tradeMarkers !== undefined) _showTradeMarkers = !!c.tradeMarkers;
    if (typeof _showEarnings     !== 'undefined' && c.earnings     !== undefined) _showEarnings     = !!c.earnings;
    if (typeof _showSectorEtf    !== 'undefined' && c.sectorEtf    !== undefined) _showSectorEtf    = !!c.sectorEtf;
    if (typeof _showAutoLines    !== 'undefined' && c.autoLines    !== undefined) _showAutoLines    = !!c.autoLines;
}

/**
 * Lädt Basket-Zustand in den globalen State.
 */
function basketShowIndex() {
    var b = baskets[currentBasket];
    return !b || b.showIndex !== false;
}

function loadBasketState() {
    var b = baskets[currentBasket];
    if (!b) return;
    // Nur noch die Zusammensetzung: Zeitraum, Kerzengröße, Indikatoren und die
    // Chart-Schalter hängen am Benutzer (chartPrefsLoad) und bleiben beim
    // Basket-Wechsel stehen.
    WEIGHTS = Object.assign({}, b.weights || {});
    updateDerivedConfig();
    loadPerfDate();
}

/**
 * Stellt das Seit-Datum aus dem Basket wieder her.
 */
function loadPerfDate() {
    var b = baskets[currentBasket];
    var d = b ? (b.perfSinceDate || '') : '';
    var el = document.getElementById('perfSinceDate');
    if (el) el.value = d;
    var h = document.getElementById('sinceHeader');
    if (h) h.textContent = d ? 'Seit ' + d.slice(5) : 'Seit';
}

/**
 * Wechselt den aktiven Basket.
 */
async function switchBasket(id) {
    saveCurrentBasketState();
    currentBasket = id;
    loadBasketState();
    updateDerivedConfig();
    if (typeof renderBasketSelect === 'function') renderBasketSelect();
    if (typeof updateChartTitle   === 'function') updateChartTitle();
    if (typeof syncUIState        === 'function') syncUIState();
    if (typeof renderWatchlist    === 'function') renderWatchlist();
    allCandles  = [];
    currentView = basketShowIndex() ? 'index' : (Object.keys(WEIGHTS)[0] || 'index');
    drawings    = [];
    _fitOnLoad  = true;
    await loadData();
    loadDrawings();
}

/**
 * Erstellt einen neuen Basket.
 */
async function addBasket() {
    var name = prompt('Name des neuen Baskets:', 'Neues Portfolio');
    if (!name) return;
    var id = 'basket_' + Date.now();
    baskets[id] = {
        name: name, weights: {}, period: 180, tf: '1D',
        perfSinceDate: '', indicators: { ma50: false, ma200: false, reg: false }, logScale: false
    };
    await saveBasketsToServer();
    await switchBasket(id);
}

/**
 * Benennt den aktuellen Basket um.
 */
async function renameBasket() {
    var b = baskets[currentBasket];
    if (!b) return;
    var name = prompt('Neuer Name:', b.name);
    if (!name) return;
    b.name = name;
    if (typeof renderBasketSelect === 'function') renderBasketSelect();
    if (typeof updateChartTitle   === 'function') updateChartTitle();
    if (typeof updateChartMeta    === 'function') updateChartMeta();
    await saveBasketsToServer();
}

/**
 * Löscht den aktuellen Basket.
 */
async function deleteBasket() {
    if (Object.keys(baskets).length <= 1) {
        alert('Mindestens ein Basket muss vorhanden sein.');
        return;
    }
    var b = baskets[currentBasket];
    if (!confirm('"' + (b ? b.name : '') + '" löschen?')) return;
    delete baskets[currentBasket];
    currentBasket = Object.keys(baskets)[0];
    await saveBasketsToServer();
    loadBasketState();
    if (typeof renderBasketSelect === 'function') renderBasketSelect();
    allCandles = [];
    currentView = 'index';
    await loadData();
}

// ╔══════════════════════════════════════════════════════════╗
// ║ 10. NOTIZEN                                               ║
// ╚══════════════════════════════════════════════════════════╝

var _notesTimer = null;

function loadNotes() {
    fetch('/api/notes').then(function(r) { return r.json(); }).then(function(d) {
        var el = document.getElementById('notesArea');
        if (el) el.value = d.text || '';
    }).catch(function(e) { console.warn('loadNotes failed:', e); });
}

function saveNotes() {
    var el = document.getElementById('notesArea');
    if (!el) return;
    fetch('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: el.value })
    }).catch(function(e) { console.warn('saveNotes failed:', e); });
}

// ╔══════════════════════════════════════════════════════════╗
// ║ 11. ZEICHNUNGEN                                           ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Gibt den View-Key für Zeichnungen zurück.
 * Index:  'index:basket_id'
 * Ticker: 'ticker:AAPL'
 */
function getViewKey() {
    return currentView === 'index'
        ? 'index:' + currentBasket
        : 'ticker:' + currentView;
}

async function loadDrawings() {
    try {
        var r = await fetch('/api/drawings?view=' + getViewKey(), { cache: 'no-store' });
        drawings = await r.json();
        if (typeof onDrawingsLoaded === 'function') onDrawingsLoaded(drawings);
        else if (typeof redrawAll === 'function') redrawAll();
    } catch (e) {
        console.warn('loadDrawings failed:', e);
    }
}

async function saveDrawing(drawing) {
    try {
        await fetch('/api/drawings?view=' + getViewKey(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(drawing)
        });
    } catch (e) {
        console.warn('saveDrawing failed:', e);
    }
}

async function deleteDrawing(id) {
    try {
        await fetch('/api/drawings/' + id + '?view=' + getViewKey(), { method: 'DELETE' });
    } catch (e) {
        console.warn('deleteDrawing failed:', e);
    }
}

async function clearAllDrawings() {
    try {
        await fetch('/api/drawings?view=' + getViewKey(), { method: 'DELETE' });
        drawings = [];
        if (typeof onDrawingsCleared === 'function') onDrawingsCleared();
        else if (typeof redrawAll === 'function') redrawAll();
    } catch (e) {
        console.warn('clearAllDrawings failed:', e);
    }
}

// ╔══════════════════════════════════════════════════════════╗
// ║ 12. IMPORT / EXPORT                                       ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Parst TXT-Import-Format: "AAPL 10" oder "AAPL,10"
 */
function parseTxt(text) {
    var weights = {};
    text.split('\n').forEach(function(line) {
        line = line.trim();
        if (!line) return;
        var parts = line.split(/[\s,]+/);
        var sym = (parts[0] || '').toUpperCase();
        var w   = parseInt(parts[1] || '1', 10);
        if (sym && !isNaN(w)) weights[sym] = w;   // negativ = Short erlaubt
    });
    return weights;
}

/**
 * Exportiert aktuellen Basket als TXT.
 */
function exportTxt() {
    var text = Object.keys(WEIGHTS).map(function(sym) {
        return sym + ' ' + (WEIGHTS[sym] || 0);
    }).join('\n');
    var blob = new Blob([text], { type: 'text/plain' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (baskets[currentBasket] ? baskets[currentBasket].name : 'portfolio') + '.txt';
    a.click();
}

// ╔══════════════════════════════════════════════════════════╗
// ║ 13. HILFSFUNKTIONEN                                       ║
// ╚══════════════════════════════════════════════════════════╝

/**
 * Markiert den Speichern-Button als ungespeichert (orange).
 * Wird aufgerufen wenn State sich ändert.
 */
function markUnsaved() {
    var btn = document.getElementById('saveBtn');
    if (btn && !btn.disabled) {
        btn.textContent = '● Speichern';
        btn.style.background = '#e67e22';
    }
}

/**
 * Navigiert zur nächsten/vorherigen Watchlist-Position.
 * Wird von Keyboard-Navigation (Desktop) aufgerufen.
 */
/**
 * Reihenfolge der Ticker in der Kursliste. Die Pfeiltasten müssen genau dieser
 * Reihenfolge folgen — sie liefen früher in Einfügereihenfolge, ohne Gewicht-0-
 * Ticker und immer mit Index-Zeile, und sprangen deshalb scheinbar willkürlich.
 */
function watchlistTicker() {
    var gruppen = watchlistGruppen();
    if (!gruppen) return Object.keys(WEIGHTS).sort();
    return gruppen.reduce(function(alle, g) { return alle.concat(g.syms); }, []);
}

/** Haken „Nach Sektor gruppieren" in der Verwaltung — in jedem Basket möglich. */
function basketGroupBySector() {
    var b = baskets[currentBasket];
    return !!(b && b.groupBySector);
}

/** Haken „Nach Branche gruppieren" — allein je Branche, mit dem Sektor-Haken als
    Unterteilung innerhalb jedes Sektors. */
function basketGroupByIndustry() {
    var b = baskets[currentBasket];
    return !!(b && b.groupByIndustry);
}

/** Wird die Kursliste überhaupt gruppiert (Sektor und/oder Branche)? */
function basketGruppiert() {
    return basketGroupBySector() || basketGroupByIndustry();
}

/**
 * Kursliste gruppiert, je nach den beiden Haken in der Verwaltung:
 *   nur Sektor   → [{ art: 'sektor',  sector, syms }]
 *   nur Branche  → [{ art: 'branche', industry, sector, syms }]
 *   beide        → [{ art: 'sektor',  sector, syms, unter: [{ art: 'branche', industry, sector, syms }] }]
 * Namen A→Z, darin die Ticker A→Z. Werte ohne Sektor bzw. Branche (ETFs, Indizes,
 * Futures) bilden jeweils die letzte Gruppe mit sector/industry = null; die Gruppe
 * „Ohne Sektor" wird nicht weiter unterteilt. Bei Unterteilung stehen die syms eines
 * Sektors in der Reihenfolge der Branchen darunter — so folgen die Pfeiltasten
 * (watchlistTicker) genau der angezeigten Liste.
 * Liefert null, wenn nicht gruppiert wird — auch solange noch kein einziger Sektor
 * (bzw. keine Branche) bekannt ist (sie treffen nach dem Start erst nach den
 * Positionen ein): eine Liste mit der einzigen Überschrift „Ohne Sektor" wäre bloß
 * irreführend.
 */
function watchlistGruppen() {
    var nachSektor = basketGroupBySector(), nachBranche = basketGroupByIndustry();
    if (!nachSektor && !nachBranche) return null;
    var syms = Object.keys(WEIGHTS).sort();
    function branche(sym) { return ibkrIndustries[sym]; }

    if (!nachSektor) {
        var br = _wlTeilen(syms, branche);
        if (!br.bekannt) return null;
        return br.gruppen.map(function(g) {
            // Eine Branche gehört zu genau einem Sektor — der gibt die Farbe.
            return { art: 'branche', industry: g.name,
                     sector: g.name ? (ibkrSectors[g.syms[0]] || null) : null, syms: g.syms };
        });
    }

    var sek = _wlTeilen(syms, function(sym) { return ibkrSectors[sym]; });
    if (!sek.bekannt) return null;
    return sek.gruppen.map(function(g) {
        var gruppe = { art: 'sektor', sector: g.name, syms: g.syms };
        if (nachBranche && g.name) {
            gruppe.unter = _wlTeilen(g.syms, branche).gruppen.map(function(u) {
                return { art: 'branche', industry: u.name, sector: g.name, syms: u.syms };
            });
            gruppe.syms = gruppe.unter.reduce(function(alle, u) { return alle.concat(u.syms); }, []);
        }
        return gruppe;
    });
}

/**
 * syms (schon A→Z) nach schluessel(sym) aufteilen: { gruppen: [{ name, syms }], bekannt }.
 * Gruppen nach Namen A→Z (ohne Groß/Klein), Werte ohne Schlüssel als letzte Gruppe
 * mit name = null; bekannt = ob überhaupt ein Wert einen Schlüssel hatte.
 */
function _wlTeilen(syms, schluessel) {
    var nach = {}, ohne = [];
    syms.forEach(function(sym) {
        var k = schluessel(sym);
        if (k) (nach[k] = nach[k] || []).push(sym);
        else   ohne.push(sym);
    });
    var namen = Object.keys(nach).sort(function(a, b) {
        return a.localeCompare(b, undefined, { sensitivity: 'base' });
    });
    var gruppen = namen.map(function(n) { return { name: n, syms: nach[n] }; });
    if (ohne.length) gruppen.push({ name: null, syms: ohne });
    return { gruppen: gruppen, bekannt: namen.length > 0 };
}

function navigateWatchlist(dir) {
    var syms = (basketShowIndex() ? ['index'] : []).concat(watchlistTicker());
    if (!syms.length) return;
    var idx  = syms.indexOf(currentView);
    // Angezeigter Wert steht nicht in der Liste (z.B. aus der Heatmap geöffnet):
    // ↓ beginnt oben, ↑ unten
    var next = idx < 0 ? syms[dir > 0 ? 0 : syms.length - 1]
                       : syms[(idx + dir + syms.length) % syms.length];
    switchView(next);
    // Markierung sofort umsetzen; nach dem Laden zeichnet switchView die Liste ohnehin
    // neu. Sonst hinkt sie bei schnellem Tippen den Kursabrufen hinterher.
    // Die gewählte Zeile in den sichtbaren Bereich holen – nur hier, beim Blättern,
    // nicht bei jedem Neuzeichnen (sonst zöge ein Kurs-Update die Liste weg, während
    // man selbst scrollt).
    _wlZurAktivenZeile = true;
    if (typeof renderWatchlist === 'function') renderWatchlist();
}

/** Beim nächsten renderWatchlist() die aktive Zeile in den sichtbaren Bereich holen. */
var _wlZurAktivenZeile = false;

// ╔══════════════════════════════════════════════════════════╗
// ║ 14. IBKR FLEX QUERY                                       ║
// ╚══════════════════════════════════════════════════════════╝

var ibkrPositions = [];   // Geladene IBKR-Positionen
var ibkrCash      = [];   // Geladene IBKR-Cash-Balances
var ibkrTrades    = [];   // Geladene IBKR-Trades
var ibkrLastSync  = null; // ISO-Timestamp des letzten Syncs
var ibkrIsinMap   = {};   // ISIN → Yahoo-Symbol (persistentes Mapping)
var ibkrSectors   = {};   // Yahoo-Symbol → GICS-Sektor (via /api/ticker/info, gecacht)
var tickerSplits  = {};   // Yahoo-Symbol → [{date, ratio}] aufsteigend (via /api/splits)
var ibkrIndustries= {};   // Yahoo-Symbol → Subsektor/Industry (via /api/ticker/info, gecacht)

// Konten außerhalb von IBKR (Seite „Konten"). Steht hier, weil der Portfolio-
// Report die Summen schon braucht, bevor die Konten-Seite je geöffnet wurde.
var kontenState = { accounts: [], summary: null, verlauf: [] };

// Kontoarten und ihre Beschriftung — Reihenfolge = Reihenfolge im Auswahlfeld.
var KONTO_ARTEN = {
    giro:      'Girokonto',
    tagesgeld: 'Tagesgeld',
    depot:     'Depot',
    darlehen:  'Darlehen',
    sachwert:  'Sachwert'
};

// Kontoarten, für die es Buchungen gibt (alles außer Sachwerten). Beim Depot
// betreffen sie nur das Verrechnungskonto — siehe UMSATZ_ARTEN in main.py.
var KONTO_UMSATZ_ARTEN = ['giro', 'tagesgeld', 'darlehen', 'depot'];

/** Nur die IBKR-Positionen (ohne die Depots aus der Konten-Seite). */
function ibkrPositionsIbkr() {
    return (ibkrPositions || []).filter(function(p) {
        return !p.account || p.account === 'IBKR';
    });
}

/**
 * Beitrag eines Kontos in Euro, immer positiv (das Minus eines Darlehens setzt
 * erst die Summe). Depots werden mit Live-Kursen gerechnet, sofern die
 * Positionen geladen sind — sonst gilt der Wert vom Server.
 */
function kontoWert(a) {
    if (a.kind !== 'depot') return a.value || 0;
    // Live-Bewertung steht in desktop.js; fehlt sie, zählt der Server-Wert.
    if (typeof ibkrLiveValue !== 'function' || typeof ibkrCcyFx !== 'function') return a.value || 0;
    var ccyFx = ibkrCcyFx();
    var live  = (ibkrPositions || []).reduce(function(s, p) {
        return p.account === a.name ? s + ibkrLiveValue(p, ccyFx) : s;
    }, 0);
    // Verrechnungskonto steckt in value, aber nicht in den Positionen
    return live ? live + (a.balance || 0) * (a.fx_rate || 1) : (a.value || 0);
}

// Auflösung Trade/Position → Yahoo-Symbol des Charts.
// ISIN-Mapping hat Vorrang (venue-unabhängig); sonst Symbol-Fallback,
// damit US-Ticker ohne manuelles Mapping weiter matchen.
function ibkrTradeYahoo(t) {
    if (t.isin && ibkrIsinMap[t.isin]) return ibkrIsinMap[t.isin];
    // Trade ohne ISIN (ältere Rows, Confirmations): über die Position gehen — und
    // zwar MIT deren ISIN-Mapping, sonst greift „Mappen" für solche Trades nie.
    var p = (ibkrPositions || []).find(function(x) { return x.symbol === t.symbol; });
    if (p) return ibkrPosYahoo(p);
    return t.symbol;
}
function ibkrPosYahoo(p) {
    if (p.isin && ibkrIsinMap[p.isin]) return ibkrIsinMap[p.isin];
    return p.yahoo_symbol || p.symbol;
}

// Kleinwährungen bei Yahoo (Pence usw.) — IBKR rechnet in der Hauptwährung.
var _EX_KLEIN = { GBp: 'GBP', GBX: 'GBP', ZAc: 'ZAR', ILA: 'ILS' };

/**
 * Faktor von einem IBKR-Kurs auf die Notierung des Charts. IBKR meldet Londoner
 * Werte in Pfund (HLMA 26.60 GBP), Yahoo notiert HLMA.L in Pence (2660 GBp) —
 * ohne Faktor 100 lagen Trade-Pfeile und Einstandslinie weit unter dem Chart.
 */
function ibkrChartFaktor(sym, ibkrCcy) {
    var yc = tickerCurrencies[sym];
    return yc && _EX_KLEIN[yc] && _EX_KLEIN[yc] === String(ibkrCcy || '').toUpperCase() ? 100 : 1;
}

/**
 * Faktor, der einen historischen Trade auf die heutige Kursskala bringt:
 * Kurs / f, Stückzahl * f. Produkt aller Splits NACH dem Handelstag.
 *
 * Warum das nötig ist: die Kurse in der Datenbank sind split-bereinigt (Yahoo
 * liefert sie so, `_reconcile_splits` zieht Altdaten nach), die Ausführungskurse
 * und Stückzahlen aus dem IBKR-Flex-Report sind dagegen die historisch echten.
 * Ein Kauf vor einem 4:1-Split saß dadurch viermal zu hoch im Chart, und
 * „Käufe minus Verkäufe" ergab einen Bestand auf zwei verschiedenen Skalen.
 *
 * Das Split-Datum ist der Ex-Tag, also der erste Handelstag auf der NEUEN Skala.
 * Ein Trade an diesem Tag ist schon neu, deshalb strikt `>`.
 */
function splitFactorSince(sym, dateStr) {
    var evs = tickerSplits[sym];
    if (!evs || !evs.length || !dateStr) return 1;
    var d = String(dateStr).slice(0, 10);
    var f = 1;
    for (var i = 0; i < evs.length; i++) {
        if (evs[i].date > d && evs[i].ratio > 0) f *= evs[i].ratio;
    }
    return f;
}

/**
 * Aktien-Trades eines Tickers, aufsteigend nach Datum. Einzige Auswahlstelle für
 * Chart-Pfeile UND Trade-Fenster — beide müssen dieselben Trades sehen, sonst
 * widersprechen sich Pfeile und Tabelle.
 * Nur `STK`: Optionen und Anleihen mischen sich sonst in die Stückzahlen.
 */
function ibkrStockTrades(sym) {
    if (!sym || sym === 'index' || !ibkrTrades) return [];
    return ibkrTrades.filter(function(t) {
        return ibkrTradeYahoo(t) === sym && (t.asset_class || '').toUpperCase() === 'STK';
    }).sort(function(a, b) {
        return a.trade_date < b.trade_date ? -1 : a.trade_date > b.trade_date ? 1 : 0;
    }).map(function(t) {
        // Kopie mit den Werten auf heutiger Skala. `price`/`quantity` bleiben
        // unangetastet — die Trade-Tabelle zeigt, was wirklich gehandelt wurde.
        // Alles, was mit dem Chart oder dem heutigen Bestand verrechnet wird,
        // nimmt adj_price/adj_quantity.
        var f = splitFactorSince(sym, t.trade_date);
        var c = Object.assign({}, t);
        c.split_factor = f;
        c.adj_price    = (t.price    || 0) / f;
        c.adj_quantity = (t.quantity || 0) * f;
        return c;
    });
}

/**
 * Aktueller IBKR-Bestand eines Tickers — der Anker jeder Bestandsrechnung.
 * Nicht (mehr) im Depot ⇒ 0, die Position ist geschlossen.
 *
 * Warum überhaupt ein Anker: Die Flex-Historie reicht nur so weit zurück, wie die
 * Query eingestellt ist. Käufe von davor fehlen, deshalb ergibt „Summe Käufe minus
 * Summe Verkäufe" einen zu kleinen, oft negativen Bestand. Vom bekannten Endstand
 * rückwärts gerechnet stimmt der Verlauf dagegen immer am rechten Rand.
 */
function ibkrCurrentQty(sym) {
    var p = (ibkrPositions || []).find(function(x) {
        return ibkrPosYahoo(x) === sym || x.symbol === sym;
    });
    return p ? (p.quantity || 0) : 0;
}

/**
 * Bestand, mit dem die bekannte Historie *beginnt* — also das, was vor dem ersten
 * bekannten Trade schon da war. 0 heißt: die Historie ist lückenlos.
 */
function ibkrCarryInQty(sym) {
    // adj_quantity: der IBKR-Bestand steht auf heutiger Skala, die Trades nicht.
    // Ohne Umrechnung wäre die Differenz bei jedem Split-Papier Unsinn.
    var traded = ibkrStockTrades(sym).reduce(function(s, t) {
        var buy = (t.action || '').toUpperCase().indexOf('BUY') >= 0;
        return s + (buy ? Math.abs(t.adj_quantity || 0) : -Math.abs(t.adj_quantity || 0));
    }, 0);
    return ibkrCurrentQty(sym) - traded;
}

async function ibkrLoadPositions() {
    try {
        var r = await fetch('/api/ibkr/positions');
        ibkrPositions = await r.json();
        if (ibkrPositions.length > 0) ibkrLastSync = ibkrPositions[0].last_sync;
        logIt(3, 'IBKR', ibkrPositions.length + ' Positionen geladen'
            + (ibkrLastSync ? ', Sync ' + String(ibkrLastSync).slice(0, 16).replace('T', ' ') : ''));
        return ibkrPositions;
    } catch(e) {
        logIt(1, 'IBKR', 'Positionen laden fehlgeschlagen: ' + e.message);
        ibkrPositions = [];
        return [];
    }
}

// Sektor einer Position (aus dem gecachten ibkrSectors-Map). null = unbekannt/kein Aktien-Sektor.
function ibkrPosSector(p) {
    return ibkrSectors[ibkrPosYahoo(p)] || null;
}

// Subsektor (yfinance "industry") einer Position. null = unbekannt/kein Aktien-Subsektor.
function ibkrPosIndustry(p) {
    return ibkrIndustries[ibkrPosYahoo(p)] || null;
}

// Lädt für alle Aktien-Positionen (STK, qty>0) GICS-Sektor + Subsektor via /api/ticker/info.
// Der Endpoint cached serverseitig (stale-while-revalidate) → nach dem ersten Abruf instant.
// Läuft mit begrenzter Parallelität, um Yahoo nicht zu überlasten.
async function ibkrLoadSectors() {
    var syms = {};
    (ibkrPositions || []).forEach(function(p) {
        if ((p.asset_class || '').toUpperCase() !== 'STK') return;
        if ((p.quantity || 0) <= 0) return;
        var sym = ibkrPosYahoo(p);
        if (sym) syms[sym] = true;
    });
    return sektorenLaden(Object.keys(syms));
}

/**
 * Sektor und Subsektor beliebiger Ticker in ibkrSectors/ibkrIndustries laden (der
 * Name stammt aus der Zeit, als nur das Depot gruppiert wurde – die Tabellen gelten
 * für jeden Ticker). Schon bekannte werden übersprungen; ein Ticker ohne Sektor
 * (ETF, Index, Future) oder ein Fehlschlag wird als null vermerkt und nicht erneut
 * gefragt.
 */
async function sektorenLaden(liste) {
    var todo = (liste || []).filter(function(sym) { return sym && !(sym in ibkrSectors); });
    if (!todo.length) return ibkrSectors;

    var idx = 0;
    async function worker() {
        while (idx < todo.length) {
            var sym = todo[idx++];
            try {
                var r = await fetch('/api/ticker/info/' + encodeURIComponent(sym));
                var d = await r.json();
                var ok = d && d.ok !== false;
                ibkrSectors[sym]    = (ok && d.sector)   ? d.sector   : null;
                ibkrIndustries[sym] = (ok && d.industry) ? d.industry : null;
            } catch(e) {
                ibkrSectors[sym]    = null;
                ibkrIndustries[sym] = null;
            }
        }
    }
    // max. 4 parallele Abrufe
    var pool = [];
    for (var i = 0; i < 4; i++) pool.push(worker());
    await Promise.all(pool);
    return ibkrSectors;
}

async function ibkrLoadCash() {
    try {
        var r = await fetch('/api/ibkr/cash');
        ibkrCash = await r.json();
        if (ibkrCash.length > 0 && !ibkrLastSync) ibkrLastSync = ibkrCash[0].last_sync;
        logIt(5, 'IBKR', ibkrCash.length + ' Cash-Salden geladen');
        return ibkrCash;
    } catch(e) {
        logIt(1, 'IBKR', 'Cash laden fehlgeschlagen: ' + e.message);
        ibkrCash = [];
        return [];
    }
}

/**
 * Split-Historie aller Ticker (Ex-Datum + Faktor). Wird zusammen mit den Trades
 * geladen: ohne sie stünden Pfeile und Stückzahlen bei Split-Papieren falsch.
 */
async function loadSplits() {
    try {
        var r = await fetch('/api/splits', { cache: 'no-store' });
        tickerSplits = await r.json() || {};
        var n = Object.keys(tickerSplits).length;
        if (n) logIt(6, 'Kurse', 'Splits geladen für ' + n + ' Ticker: '
            + Object.keys(tickerSplits).map(function(k) {
                return k + '(' + tickerSplits[k].length + ')';
              }).join(', '));
        return tickerSplits;
    } catch (e) {
        logIt(2, 'Kurse', 'Splits laden fehlgeschlagen: ' + e.message);
        tickerSplits = {};
        return {};
    }
}

async function ibkrLoadTrades() {
    try {
        await loadSplits();
        var r = await fetch('/api/ibkr/trades');
        ibkrTrades = await r.json();
        logIt(3, 'IBKR', ibkrTrades.length + ' Trades geladen');
        return ibkrTrades;
    } catch(e) {
        logIt(1, 'IBKR', 'Trades laden fehlgeschlagen: ' + e.message);
        ibkrTrades = [];
        return [];
    }
}

async function ibkrLoadIsinMap() {
    try {
        var r = await fetch('/api/ibkr/isin-map');
        var rows = await r.json();
        ibkrIsinMap = {};
        (rows || []).forEach(function(m) {
            if (m.isin && m.yahoo_symbol) ibkrIsinMap[m.isin] = m.yahoo_symbol;
        });
        return ibkrIsinMap;
    } catch(e) {
        console.warn('ibkrLoadIsinMap failed:', e);
        ibkrIsinMap = {};
        return {};
    }
}

async function ibkrSaveIsinMap(isin, yahooSymbol, displayName) {
    var r = await fetch('/api/ibkr/isin-map', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({isin: isin, yahoo_symbol: yahooSymbol, display_name: displayName || null})
    });
    return await r.json();
}

async function ibkrSaveConfig(token, queryId, queryIdTrades, queryIdTax) {
    var r = await fetch('/api/ibkr/config', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({flex_token: token, query_id: queryId,
                              query_id_trades: queryIdTrades || '', query_id_tax: queryIdTax || ''})
    });
    return await r.json();
}

async function ibkrDoSync() {
    var r = await fetch('/api/ibkr/sync');
    return await r.json();
}

// ── Konten & Vermögen ────────────────────────────────────────────────────────
// Alles, was nicht bei IBKR liegt: Girokonten, Tagesgeld, weitere Depots,
// Darlehen und Sachwerte. Siehe main.py, Abschnitt "Konten & Vermögen".

async function kontenLaden() {
    var r = await fetch('/api/konten');
    return await r.json();
}

async function kontenSpeichern(konto) {
    var r = await fetch('/api/konten', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(konto)
    });
    return await r.json();
}

async function kontenLoeschen(id) {
    var r = await fetch('/api/konten/' + encodeURIComponent(id), { method: 'DELETE' });
    return await r.json();
}

async function kontenVerlaufLaden(id) {
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/verlauf');
    return await r.json();
}

/** Stand nachtragen/korrigieren. value = null löscht den Eintrag des Tages. */
async function kontenVerlaufSetzen(id, datum, wert) {
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/verlauf', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ date: datum, value: wert })
    });
    return await r.json();
}

async function kontenPositionenLaden(id) {
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/positionen');
    return await r.json();
}

/**
 * Depotauszug einlesen. Ohne `positionen` ist es eine Vorschau (nichts wird
 * geschrieben), mit `positionen` wird die bestätigte Liste übernommen.
 */
async function kontenImport(id, text, positionen) {
    var body = { text: text };
    if (positionen) { body.bestaetigt = true; body.positionen = positionen; }
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/import', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
    });
    return await r.json();
}

// ── Kontoumsätze (camt / CSV) ────────────────────────────────────────────────
// Siehe main.py, Abschnitt „Kontoumsätze einlesen". Ohne `bestaetigt` ist jeder
// Aufruf eine reine Vorschau — es wird nichts geschrieben.

async function kontenUmsaetzeLaden(id, limit) {
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/umsaetze'
                        + (limit ? '?limit=' + limit : ''));
    return await r.json();
}

/**
 * Dateien einlesen — camt-XML, das ZIP der Bank oder eine CSV, auch mehrere auf
 * einmal. Der Stapel wird zweimal hochgeladen (Vorschau, dann Übernehmen);
 * dafür hält der Server nichts zwischen den beiden Aufrufen vor.
 */
async function kontenUmsaetzeDateien(id, dateien, bestaetigt) {
    var fd = new FormData();
    for (var i = 0; i < dateien.length; i++) fd.append('dateien', dateien[i]);
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/umsaetze/dateien'
                        + (bestaetigt ? '?bestaetigt=1' : ''), { method: 'POST', body: fd });
    return await r.json();
}

/** Umsätze aus eingefügtem Text (CSV oder eine einzelne camt-XML). */
async function kontenUmsaetzeText(id, text, bestaetigt) {
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/umsaetze', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ text: text, bestaetigt: !!bestaetigt })
    });
    return await r.json();
}

/**
 * Depotverlauf aus Bestand und Buchungen rückwärts rechnen. Ohne `schreiben`
 * ist es eine reine Probe — dann lässt sich vorher sehen, ob die Gegenproben
 * aufgehen, bevor der Verlauf überschrieben wird.
 */
async function kontenRueckrechnung(id, schreiben) {
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/rueckrechnung'
                        + (schreiben ? '' : '?probe=1'), { method: 'POST' });
    return await r.json();
}

async function kontenUmsaetzeLoeschen(id) {
    var r = await fetch('/api/konten/' + encodeURIComponent(id) + '/umsaetze',
                        { method: 'DELETE' });
    return await r.json();
}

/**
 * Vermögensübersicht. `ibkrLive` ist der mit Live-Kursen gerechnete IBKR-Wert;
 * ohne ihn nimmt der Server den Stand vom letzten Sync. Der Aufruf schreibt
 * nebenbei den Tagesstand fort — daher entsteht die Kurve allein durchs Benutzen.
 */
async function vermoegenLaden(ibkrLive) {
    var q = (ibkrLive === undefined || ibkrLive === null) ? '' : '?ibkr=' + encodeURIComponent(ibkrLive);
    var r = await fetch('/api/vermoegen' + q);
    return await r.json();
}

async function vermoegenVerlaufLaden() {
    var r = await fetch('/api/vermoegen/verlauf');
    return await r.json();
}

/** Trägt den IBKR-Depotwert für ein zurückliegendes Datum nach. */
async function vermoegenVerlaufSetzen(datum, ibkrWert) {
    var r = await fetch('/api/vermoegen/verlauf', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ date: datum, ibkr: ibkrWert })
    });
    return await r.json();
}

/**
 * Erzeugt CSV im IBKR Basket Trader Format aus dem Vergleich
 * aktiver Basket-Gewichte mit IBKR-Ist-Positionen.
 *
 * Ausdrücklich NUR die IBKR-Positionen: aus dieser Liste werden echte Orders.
 * Bestände in einem anderen Depot (Seite „Konten") würden das Ordervolumen
 * verfälschen, weil IBKR sie nicht kennt.
 */
function ibkrBuildExportCsv() {
    var eigene = ibkrPositionsIbkr();
    var totalPortValue = eigene.reduce(function(s, p) { return s + (p.position_value || 0); }, 0);
    if (totalPortValue <= 0) return null;

    var tickers = Object.keys(WEIGHTS).filter(function(s) { return (WEIGHTS[s] || 0) > 0; });
    if (tickers.length === 0) return null;
    var totalWeight = tickers.reduce(function(s, sym) { return s + (WEIGHTS[sym] || 0); }, 0);

    var ibkrMap = {};
    eigene.forEach(function(p) { ibkrMap[p.symbol] = p; });

    var rows = [['Symbol', 'Action', 'Quantity']];
    tickers.forEach(function(sym) {
        var targetValue = (WEIGHTS[sym] / totalWeight) * totalPortValue;
        var pos         = ibkrMap[sym];
        var markPrice   = pos ? (pos.mark_price || 0) : 0;
        var curQty      = pos ? (pos.quantity   || 0) : 0;
        if (markPrice <= 0) return;
        var targetQty = Math.round(targetValue / markPrice);
        var diff      = targetQty - curQty;
        if (Math.abs(diff) < 1) return;
        rows.push([sym, diff > 0 ? 'BUY' : 'SELL', String(Math.abs(diff))]);
    });

    return rows.length > 1 ? rows.map(function(r) { return r.join(','); }).join('\n') : null;
}

