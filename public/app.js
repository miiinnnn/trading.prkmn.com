(() => {
  "use strict";

  const COLORS = {
    bg: "#0f0f0f",
    bull: "#f7f7f7",
    bullBorder: "#f7f7f7",
    bullWick: "#f7f7f7",
    bear: "#8396b1",
    bearBorder: "#8396b1",
    bearWick: "#8396b1",
    ema: "#089981",
    border: "#242424",
    text: "#b2b5be",
    crosshair: "#9698a1",
    crosshairLabel: "#262626",
    dayBreak: "rgba(200, 204, 212, 0.24)",
    svpPoc: "#e91e63",
    svpVaLine: "#dbdbdb",
    svpVaUp: "rgba(38, 198, 218, 0.40)",
    svpVaDown: "rgba(236, 64, 122, 0.40)",
    svpUp: "rgba(38, 198, 218, 0.20)",
    svpDown: "rgba(236, 64, 122, 0.20)",
    sessAsia: "rgba(41, 98, 255, 0.15)",
    sessLondon: "rgba(242, 54, 69, 0.15)",
    sessNyAm: "rgba(8, 153, 129, 0.15)",
    sessNyPm: "rgba(103, 58, 183, 0.15)",
    patLine: "#dbdbdb",
    patRing: "#f7f7f7",
  };

  // Killzone / Session Boxes in America/New_York (ET) minutes from midnight
  const SESSION_DEFS = [
    { id: "asia", startMin: 20 * 60, endMin: 24 * 60, colorKey: "sessAsia" },        // 20:00 - 00:00 ET
    { id: "london", startMin: 2 * 60, endMin: 5 * 60, colorKey: "sessLondon" },     // 02:00 - 05:00 ET
    { id: "ny_am", startMin: 9 * 60 + 30, endMin: 11 * 60, colorKey: "sessNyAm" },  // 09:30 - 11:00 ET
    { id: "ny_pm", startMin: 13 * 60, endMin: 16 * 60 + 30, colorKey: "sessNyPm" }, // 13:00 - 16:30 ET
  ];

  const SVP_ROWS = 100;
  const SVP_VALUE_AREA_PCT = 0.70;
  const SVP_WIDTH_RATIO = 0.30;

  const LOAD_THRESHOLD = 1500;
  const FIELDS_PER_BAR = 7; // 7 x 4 bytes = 28 bytes/bar

  const INTRADAY_TFS = new Set(["1m", "5m", "15m"]);
  const DATE_ONLY_TFS = new Set(["1d", "1w", "1M"]);

  const state = {
    tz: "Asia/Seoul",
    timeframe: "1m",
    manifest: null,
    loadedStartChunk: -1,
    loadedEndChunk: -1,
    adjCandles: [],
    adjEmas: [],
    htf1h: null,
    htf1d: null,
    candles: [],
    emas: [],
    showEma: true,
    showSvp: true,
    showSession: true,
    useAdj: true,
    loading: false,
  };

  const elChart = document.getElementById("chart-container");
  const elLoading = document.getElementById("loading-pill");

  function formatDateParts(unixSec, tzOverride) {
    const d = new Date(unixSec * 1000);
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tzOverride || state.tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    return Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  }

  function formatCrosshairTime(unixSec) {
    if (DATE_ONLY_TFS.has(state.timeframe)) {
      const p = formatDateParts(unixSec, "UTC");
      return state.timeframe === "1M" ? `${p.year}-${p.month}` : `${p.year}-${p.month}-${p.day}`;
    }
    const p = formatDateParts(unixSec);
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }

  function formatTickMark(unixSec, tickMarkType) {
    const isDateOnly = DATE_ONLY_TFS.has(state.timeframe);
    const p = formatDateParts(unixSec, isDateOnly ? "UTC" : undefined);
    if (tickMarkType === 0) return p.year;
    if (tickMarkType === 1) return `${p.year}-${p.month}`;
    if (tickMarkType === 2 || isDateOnly) return `${p.month}-${p.day}`;
    return `${p.hour}:${p.minute}`;
  }

  if (typeof window.LightweightCharts === "undefined") {
    elChart.innerHTML =
      '<div style="padding:24px;color:#f7f7f7">Lightweight Charts 라이브러리를 불러오지 못했습니다.</div>';
    return;
  }

  const chart = LightweightCharts.createChart(elChart, {
    layout: {
      background: { type: LightweightCharts.ColorType.Solid, color: COLORS.bg },
      textColor: COLORS.text,
      fontSize: 11,
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      attributionLogo: false,
    },
    grid: {
      vertLines: { visible: false },
      horzLines: { visible: false },
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
      vertLine: {
        color: COLORS.crosshair,
        width: 1,
        style: LightweightCharts.LineStyle.Dashed,
        labelBackgroundColor: "#262930",
      },
      horzLine: {
        color: COLORS.crosshair,
        width: 1,
        style: LightweightCharts.LineStyle.Dashed,
        labelBackgroundColor: "#262930",
      },
    },
    rightPriceScale: {
      borderColor: COLORS.border,
      scaleMargins: { top: 0.20, bottom: 0.20 },
    },
    timeScale: {
      borderColor: COLORS.border,
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 10,
      barSpacing: 7,
      minBarSpacing: 0.35,
      tickMarkFormatter: (time, tickMarkType) => formatTickMark(time, tickMarkType),
    },
    localization: {
      timeFormatter: (time) => formatCrosshairTime(time),
    },
    handleScroll: {
      mouseWheel: true,
      pressedMouseMove: true,
      horzTouchDrag: true,
      vertTouchDrag: true,
    },
    handleScale: {
      axisPressedMouseMove: true,
      mouseWheel: true,
      pinch: true,
    },
  });

  const candleSeries = chart.addCandlestickSeries({
    upColor: COLORS.bull,
    downColor: COLORS.bear,
    borderUpColor: COLORS.bullBorder,
    borderDownColor: COLORS.bearBorder,
    wickUpColor: COLORS.bullWick,
    wickDownColor: COLORS.bearWick,
    priceLineVisible: false,
    lastValueVisible: true,
    priceFormat: {
      type: "price",
      precision: 2,
      minMove: 0.25,
    },
  });

  const emaSeries = chart.addLineSeries({
    color: COLORS.ema,
    lineWidth: 1,
    lineType: LightweightCharts.LineType.Curved,
    crosshairMarkerVisible: false,
    priceLineVisible: false,
    lastValueVisible: false,
  });

  // CME Globex trading day helper (18:00 ET rollover)
  const etDateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  function getTradingDayKey(unixSec) {
    return etDateFmt.format(new Date((unixSec + 6 * 3600) * 1000));
  }

  const etTimeFmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  function getEtMinutes(unixSec) {
    const str = etTimeFmt.format(new Date(unixSec * 1000));
    const h = parseInt(str.slice(0, 2), 10) % 24;
    const m = parseInt(str.slice(3, 5), 10);
    return h * 60 + m;
  }

  function matchSessionDef(etMins) {
    for (let i = 0; i < SESSION_DEFS.length; i++) {
      const s = SESSION_DEFS[i];
      if (etMins >= s.startMin && etMins < s.endMin) return s;
    }
    return null;
  }

  // Shared helper: exact CSS X mapping derived from two visible candles via timeToCoordinate
  function buildIndexToCssX(timeScale, logicalRange, candles) {
    const n = candles.length;
    if (n < 2) return null;

    let anchorIdx = Math.max(
      0,
      Math.min(n - 2, Math.floor((logicalRange.from + logicalRange.to) * 0.5))
    );
    let anchorX = timeScale.timeToCoordinate(candles[anchorIdx].time);
    let nextX = timeScale.timeToCoordinate(candles[anchorIdx + 1].time);

    if (anchorX === null || nextX === null) {
      const lo = Math.max(0, Math.floor(logicalRange.from));
      const hi = Math.min(n - 2, Math.ceil(logicalRange.to));
      for (let k = lo; k <= hi; k++) {
        const x0 = timeScale.timeToCoordinate(candles[k].time);
        const x1 = timeScale.timeToCoordinate(candles[k + 1].time);
        if (x0 !== null && x1 !== null) {
          anchorIdx = k;
          anchorX = x0;
          nextX = x1;
          break;
        }
      }
    }
    if (anchorX === null || nextX === null) return null;
    const barStep = nextX - anchorX;
    if (!(barStep > 0)) return null;
    return (idx) => anchorX + (idx - anchorIdx) * barStep;
  }

  // 1. Session Boxes Primitive (Asia / London / NY AM / NY PM)
  class SessionBoxPrimitive {
    constructor() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
      this._candles = [];
      this._boxes = [];
      this._visible = true;
    }

    setVisible(flag) {
      this._visible = flag;
      if (this._requestUpdate) this._requestUpdate();
    }

    attached({ chart: c, series: s, requestUpdate }) {
      this._chart = c;
      this._series = s;
      this._requestUpdate = requestUpdate;
    }

    detached() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
    }

    setCandles(candles) {
      this._candles = candles;
      const boxes = [];
      let active = null;

      for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        const def = matchSessionDef(getEtMinutes(c.time));
        if (!def) {
          if (active) {
            boxes.push(active);
            active = null;
          }
          continue;
        }

        const dayKey = getTradingDayKey(c.time);
        if (active && active.id === def.id && active.dayKey === dayKey) {
          active.endIdx = i;
          if (c.high > active.high) active.high = c.high;
          if (c.low < active.low) active.low = c.low;
        } else {
          if (active) boxes.push(active);
          active = {
            id: def.id,
            dayKey,
            colorKey: def.colorKey,
            startIdx: i,
            endIdx: i,
            high: c.high,
            low: c.low,
          };
        }
      }
      if (active) boxes.push(active);

      this._boxes = boxes;
      if (this._requestUpdate) this._requestUpdate();
    }

    paneViews() {
      const self = this;
      return [
        {
          zOrder: () => "bottom",
          renderer: () => ({
            draw(target) {
              if (!self._visible || !self._chart || !self._series || self._boxes.length === 0) return;
              const timeScale = self._chart.timeScale();
              const logicalRange = timeScale.getVisibleLogicalRange();
              if (!logicalRange) return;

              const idxToCssX = buildIndexToCssX(timeScale, logicalRange, self._candles);
              if (!idxToCssX) return;

              target.useBitmapCoordinateSpace((scope) => {
                const ctx = scope.context;
                const hRatio = scope.horizontalPixelRatio;
                const vRatio = scope.verticalPixelRatio;

                ctx.save();
                for (let i = 0; i < self._boxes.length; i++) {
                  const box = self._boxes[i];
                  if (box.endIdx < logicalRange.from - 2 || box.startIdx > logicalRange.to + 2) {
                    continue;
                  }

                  const x0 = idxToCssX(box.startIdx - 0.5) * hRatio;
                  const x1 = idxToCssX(box.endIdx + 0.5) * hRatio;
                  const yTopCss = self._series.priceToCoordinate(box.high);
                  const yBotCss = self._series.priceToCoordinate(box.low);
                  if (yTopCss === null || yBotCss === null) continue;

                  const y0 = Math.round(yTopCss * vRatio);
                  const y1 = Math.round(yBotCss * vRatio);
                  const w = Math.max(1, x1 - x0);
                  const h = Math.max(1, y1 - y0);

                  ctx.fillStyle = COLORS[box.colorKey];
                  ctx.fillRect(x0, y0, w, h);
                }
                ctx.restore();
              });
            },
          }),
        },
      ];
    }
  }

  // 2. Vertical Dashed Session Separator (between previous close & next session open)
  class DaySeparatorPrimitive {
    constructor() {
      this._chart = null;
      this._requestUpdate = null;
      this._breakTimes = [];
    }

    attached({ chart: c, requestUpdate }) {
      this._chart = c;
      this._requestUpdate = requestUpdate;
    }

    detached() {
      this._chart = null;
      this._requestUpdate = null;
    }

    setCandles(candles) {
      const breaks = [];
      let prevDay = null;
      for (let i = 0; i < candles.length; i++) {
        const t = candles[i].time;
        const day = getTradingDayKey(t);
        if (prevDay !== null && day !== prevDay) {
          breaks.push({ prevTime: candles[i - 1].time, currTime: t });
        }
        prevDay = day;
      }
      this._breakTimes = breaks;
      if (this._requestUpdate) this._requestUpdate();
    }

    paneViews() {
      const self = this;
      return [
        {
          zOrder: () => "bottom",
          renderer: () => ({
            draw(target) {
              if (!self._chart || self._breakTimes.length === 0) return;
              const timeScale = self._chart.timeScale();
              const visibleRange = timeScale.getVisibleRange();
              if (!visibleRange) return;

              target.useBitmapCoordinateSpace((scope) => {
                const ctx = scope.context;
                const hRatio = scope.horizontalPixelRatio;
                const vRatio = scope.verticalPixelRatio;
                const height = scope.bitmapSize.height;

                ctx.save();
                ctx.strokeStyle = COLORS.dayBreak;
                ctx.lineWidth = 1;
                ctx.setLineDash([3 * vRatio, 3 * vRatio]);

                for (let i = 0; i < self._breakTimes.length; i++) {
                  const { prevTime, currTime } = self._breakTimes[i];
                  if (currTime < visibleRange.from) continue;
                  if (prevTime > visibleRange.to) break;
                  const xPrev = timeScale.timeToCoordinate(prevTime);
                  const xCurr = timeScale.timeToCoordinate(currTime);
                  if (xPrev === null || xCurr === null) continue;
                  const midCoord = (xPrev + xCurr) * 0.5;
                  const x = Math.round(midCoord * hRatio) + 0.5;
                  ctx.beginPath();
                  ctx.moveTo(x, 0);
                  ctx.lineTo(x, height);
                  ctx.stroke();
                }

                ctx.restore();
              });
            },
          }),
        },
      ];
    }
  }

  // 3. Session Volume Profile Primitive (Row Size 100, 70% Value Area)
  function computeSessionProfile(candles, startIdx, endIdx) {
    let minP = Infinity;
    let maxP = -Infinity;
    for (let i = startIdx; i <= endIdx; i++) {
      if (candles[i].low < minP) minP = candles[i].low;
      if (candles[i].high > maxP) maxP = candles[i].high;
    }
    if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) {
      return null;
    }

    const rowHeight = (maxP - minP) / SVP_ROWS;
    const upVol = new Float64Array(SVP_ROWS);
    const dnVol = new Float64Array(SVP_ROWS);
    let totalSessionVol = 0;

    for (let i = startIdx; i <= endIdx; i++) {
      const c = candles[i];
      const vol = c.volume || 0;
      if (vol <= 0) continue;
      totalSessionVol += vol;
      const isUp = c.close >= c.open;
      const target = isUp ? upVol : dnVol;

      const lo = c.low;
      const hi = c.high;
      if (hi <= lo) {
        const r = Math.max(0, Math.min(SVP_ROWS - 1, Math.floor((lo - minP) / rowHeight)));
        target[r] += vol;
      } else {
        const rStart = Math.max(0, Math.min(SVP_ROWS - 1, Math.floor((lo - minP) / rowHeight)));
        const rEnd = Math.max(0, Math.min(SVP_ROWS - 1, Math.floor((hi - minP) / rowHeight)));
        if (rStart === rEnd) {
          target[rStart] += vol;
        } else {
          const span = hi - lo;
          for (let r = rStart; r <= rEnd; r++) {
            const binLo = minP + r * rowHeight;
            const binHi = binLo + rowHeight;
            const overlap = Math.min(hi, binHi) - Math.max(lo, binLo);
            if (overlap > 0) {
              target[r] += vol * (overlap / span);
            }
          }
        }
      }
    }

    if (totalSessionVol <= 0) return null;

    const totVol = new Float64Array(SVP_ROWS);
    let pocIdx = 0;
    let maxRowVol = 0;
    for (let r = 0; r < SVP_ROWS; r++) {
      const tv = upVol[r] + dnVol[r];
      totVol[r] = tv;
      if (tv > maxRowVol) {
        maxRowVol = tv;
        pocIdx = r;
      }
    }

    const targetVol = totalSessionVol * SVP_VALUE_AREA_PCT;
    let vaLow = pocIdx;
    let vaHigh = pocIdx;
    let accVol = totVol[pocIdx];

    while (accVol < targetVol && (vaLow > 0 || vaHigh < SVP_ROWS - 1)) {
      const up1 = vaHigh + 1 < SVP_ROWS ? totVol[vaHigh + 1] : 0;
      const up2 = vaHigh + 2 < SVP_ROWS ? totVol[vaHigh + 2] : 0;
      const dn1 = vaLow - 1 >= 0 ? totVol[vaLow - 1] : 0;
      const dn2 = vaLow - 2 >= 0 ? totVol[vaLow - 2] : 0;

      const canUp = vaHigh < SVP_ROWS - 1;
      const canDn = vaLow > 0;

      if (canUp && (!canDn || up1 + up2 >= dn1 + dn2)) {
        if (vaHigh + 1 < SVP_ROWS) {
          vaHigh++;
          accVol += totVol[vaHigh];
        }
        if (accVol < targetVol && vaHigh + 1 < SVP_ROWS) {
          vaHigh++;
          accVol += totVol[vaHigh];
        }
      } else if (canDn) {
        if (vaLow - 1 >= 0) {
          vaLow--;
          accVol += totVol[vaLow];
        }
        if (accVol < targetVol && vaLow - 1 >= 0) {
          vaLow--;
          accVol += totVol[vaLow];
        }
      } else {
        break;
      }
    }

    return {
      startIdx,
      endIdx,
      minP,
      maxP,
      rowHeight,
      upVol,
      dnVol,
      maxRowVol,
      pocPrice: minP + (pocIdx + 0.5) * rowHeight,
      vahPrice: minP + (vaHigh + 1) * rowHeight,
      valPrice: minP + vaLow * rowHeight,
      vaLow,
      vaHigh,
    };
  }

  class SessionVolumeProfilePrimitive {
    constructor() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
      this._candles = [];
      this._sessions = [];
      this._visible = true;
    }

    setVisible(flag) {
      this._visible = flag;
      if (this._requestUpdate) this._requestUpdate();
    }

    attached({ chart: c, series: s, requestUpdate }) {
      this._chart = c;
      this._series = s;
      this._requestUpdate = requestUpdate;
    }

    detached() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
    }

    setCandles(candles) {
      this._candles = candles;
      const sessions = [];
      if (candles.length === 0) {
        this._sessions = sessions;
        if (this._requestUpdate) this._requestUpdate();
        return;
      }

      let segStart = 0;
      let curDay = getTradingDayKey(candles[0].time);
      for (let i = 1; i < candles.length; i++) {
        const day = getTradingDayKey(candles[i].time);
        if (day !== curDay) {
          const prof = computeSessionProfile(candles, segStart, i - 1);
          if (prof) sessions.push(prof);
          segStart = i;
          curDay = day;
        }
      }
      const lastProf = computeSessionProfile(candles, segStart, candles.length - 1);
      if (lastProf) sessions.push(lastProf);

      this._sessions = sessions;
      if (this._requestUpdate) this._requestUpdate();
    }

    paneViews() {
      const self = this;
      return [
        {
          zOrder: () => "bottom",
          renderer: () => ({
            draw(target) {
              if (
                !self._visible ||
                !self._chart ||
                !self._series ||
                self._candles.length < 2 ||
                self._sessions.length === 0
              ) {
                return;
              }
              const timeScale = self._chart.timeScale();
              const logicalRange = timeScale.getVisibleLogicalRange();
              if (!logicalRange) return;

              const idxToCssX = buildIndexToCssX(timeScale, logicalRange, self._candles);
              if (!idxToCssX) return;

              target.useBitmapCoordinateSpace((scope) => {
                const ctx = scope.context;
                const hRatio = scope.horizontalPixelRatio;
                const vRatio = scope.verticalPixelRatio;
                const viewW = scope.bitmapSize.width;

                ctx.save();

                for (let s = 0; s < self._sessions.length; s++) {
                  const prof = self._sessions[s];
                  if (prof.endIdx < logicalRange.from - 2 || prof.startIdx > logicalRange.to + 2) {
                    continue;
                  }

                  const xStart = idxToCssX(prof.startIdx - 0.5) * hRatio;
                  const xEnd = idxToCssX(prof.endIdx + 0.5) * hRatio;
                  const sessionWidth = Math.max(0, xEnd - xStart);
                  if (sessionWidth < 2) continue;

                  const maxBarW = sessionWidth * SVP_WIDTH_RATIO;

                  for (let r = 0; r < SVP_ROWS; r++) {
                    const uVol = prof.upVol[r];
                    const dVol = prof.dnVol[r];
                    if (uVol <= 0 && dVol <= 0) continue;

                    const binLo = prof.minP + r * prof.rowHeight;
                    const binHi = binLo + prof.rowHeight;
                    const yTopCss = self._series.priceToCoordinate(binHi);
                    const yBotCss = self._series.priceToCoordinate(binLo);
                    if (yTopCss === null || yBotCss === null) continue;

                    const yTop = Math.round(yTopCss * vRatio);
                    const yBot = Math.round(yBotCss * vRatio);
                    let barH = yBot - yTop;
                    if (barH <= 0) barH = 1;
                    const drawH = barH >= 3 ? barH - 1 : barH;

                    const upW = (uVol / prof.maxRowVol) * maxBarW;
                    const dnW = (dVol / prof.maxRowVol) * maxBarW;
                    const inVa = r >= prof.vaLow && r <= prof.vaHigh;

                    if (upW > 0.25) {
                      ctx.fillStyle = inVa ? COLORS.svpVaUp : COLORS.svpUp;
                      ctx.fillRect(xStart, yTop, upW, drawH);
                    }
                    if (dnW > 0.25) {
                      ctx.fillStyle = inVa ? COLORS.svpVaDown : COLORS.svpDown;
                      ctx.fillRect(xStart + upW, yTop, dnW, drawH);
                    }
                  }

                  const lineX0 = Math.max(0, xStart);
                  const lineX1 = Math.min(viewW, xEnd);
                  if (lineX1 <= lineX0) continue;

                  ctx.lineWidth = 1;

                  ctx.strokeStyle = COLORS.svpVaLine;
                  for (const price of [prof.vahPrice, prof.valPrice]) {
                    const yCss = self._series.priceToCoordinate(price);
                    if (yCss === null) continue;
                    const y = Math.round(yCss * vRatio) + 0.5;
                    ctx.beginPath();
                    ctx.moveTo(lineX0, y);
                    ctx.lineTo(lineX1, y);
                    ctx.stroke();
                  }

                  const pocYCss = self._series.priceToCoordinate(prof.pocPrice);
                  if (pocYCss !== null) {
                    const y = Math.round(pocYCss * vRatio) + 0.5;
                    ctx.strokeStyle = COLORS.svpPoc;
                    ctx.beginPath();
                    ctx.moveTo(lineX0, y);
                    ctx.lineTo(lineX1, y);
                    ctx.stroke();
                  }
                }

                ctx.restore();
              });
            },
          }),
        },
      ];
    }
  }

  // 4. Previous-Day VAH/POC/VAL Extension Lines + Touch Sequence Markers (1, 2, 3)
  class VaPatternHighlightPrimitive {
    constructor() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
      this._candles = [];
      this._day = null;
    }

    attached({ chart: c, series: s, requestUpdate }) {
      this._chart = c;
      this._series = s;
      this._requestUpdate = requestUpdate;
    }

    detached() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
    }

    setCandles(candles) {
      this._candles = candles;
      if (this._requestUpdate) this._requestUpdate();
    }

    setDay(dayRecord) {
      this._day = dayRecord;
      if (this._requestUpdate) this._requestUpdate();
    }

    paneViews() {
      const self = this;
      return [
        {
          zOrder: () => "top",
          renderer: () => ({
            draw(target) {
              if (!self._day || !self._chart || !self._series || self._candles.length < 2) {
                return;
              }
              const rec = self._day;
              const timeScale = self._chart.timeScale();
              const logicalRange = timeScale.getVisibleLogicalRange();
              if (!logicalRange) return;

              const idxToCssX = buildIndexToCssX(timeScale, logicalRange, self._candles);
              if (!idxToCssX) return;

              // Find target day session bar range & touch bar indices
              let sessStartIdx = -1;
              let sessEndIdx = -1;
              const touchIndices = new Map();
              for (let i = 0; i < self._candles.length; i++) {
                const t = self._candles[i].time;
                const dk = getTradingDayKey(t);
                if (dk === rec.date) {
                  if (sessStartIdx < 0) sessStartIdx = i;
                  sessEndIdx = i;
                }
                for (let j = 0; j < rec.touches.length; j++) {
                  if (t === rec.touches[j].ts) {
                    touchIndices.set(j, i);
                  }
                }
              }
              if (sessStartIdx < 0) return;

              // Apply B-ADJ offset if viewing RAW prices
              let adjOff = 0;
              if (!state.useAdj && state.manifest && state.manifest.adj_segments) {
                const segs = state.manifest.adj_segments;
                const refTs = self._candles[sessStartIdx].time;
                adjOff = segs[0].offset;
                for (let k = 1; k < segs.length; k++) {
                  if (segs[k].start <= refTs) adjOff = segs[k].offset;
                  else break;
                }
              }

              const levels = [
                { name: "VAH", px: rec.vah - adjOff, color: COLORS.patLine },
                { name: "POC", px: rec.poc - adjOff, color: COLORS.svpPoc },
                { name: "VAL", px: rec.val - adjOff, color: COLORS.patLine },
              ];

              target.useBitmapCoordinateSpace((scope) => {
                const ctx = scope.context;
                const hRatio = scope.horizontalPixelRatio;
                const vRatio = scope.verticalPixelRatio;
                const viewW = scope.bitmapSize.width;

                const x0 = Math.max(0, idxToCssX(sessStartIdx - 0.5) * hRatio);
                const x1 = Math.min(viewW, idxToCssX(sessEndIdx + 0.5) * hRatio);
                if (x1 <= x0) return;

                ctx.save();

                // 1. Extended previous-day VAH, POC, VAL dashed lines across the session
                ctx.lineWidth = 1;
                ctx.setLineDash([4 * hRatio, 4 * hRatio]);
                for (const lv of levels) {
                  const yCss = self._series.priceToCoordinate(lv.px);
                  if (yCss === null) continue;
                  const y = Math.round(yCss * vRatio) + 0.5;
                  ctx.strokeStyle = lv.color;
                  ctx.beginPath();
                  ctx.moveTo(x0, y);
                  ctx.lineTo(x1, y);
                  ctx.stroke();
                }
                ctx.setLineDash([]);

                // 2. Numbered touch sequence markers (1, 2, 3)
                const r = 7.5 * hRatio;
                ctx.font = `600 ${Math.round(9.5 * vRatio)}px -apple-system, BlinkMacSystemFont, sans-serif`;
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";

                for (let j = 0; j < rec.touches.length; j++) {
                  const barIdx = touchIndices.get(j);
                  if (barIdx === undefined) continue;
                  const tInfo = rec.touches[j];
                  const yCss = self._series.priceToCoordinate(tInfo.px - adjOff);
                  if (yCss === null) continue;

                  const cx = idxToCssX(barIdx) * hRatio;
                  const cy = yCss * vRatio;
                  const ringColor = tInfo.lvl === "POC" ? COLORS.svpPoc : COLORS.patRing;

                  ctx.fillStyle = COLORS.bg;
                  ctx.strokeStyle = ringColor;
                  ctx.lineWidth = 1.5 * hRatio;
                  ctx.beginPath();
                  ctx.arc(cx, cy, r, 0, Math.PI * 2);
                  ctx.fill();
                  ctx.stroke();

                  ctx.fillStyle = ringColor;
                  ctx.fillText(String(j + 1), cx, cy + 0.5 * vRatio);
                }

                ctx.restore();
              });
            },
          }),
        },
      ];
    }
  }

  // 5. Trade Journal Entry/Exit Overlay Primitive
  class TradeOverlayPrimitive {
    constructor() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
      this._candles = [];
      this._trade = null; // { side, entry_ts, entry_price, exit_ts?, exit_price?, pnl_pt? }
    }

    attached({ chart: c, series: s, requestUpdate }) {
      this._chart = c;
      this._series = s;
      this._requestUpdate = requestUpdate;
    }

    detached() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
    }

    setCandles(candles) {
      this._candles = candles;
      if (this._requestUpdate) this._requestUpdate();
    }

    setTrade(tr) {
      this._trade = tr;
      if (this._requestUpdate) this._requestUpdate();
    }

    paneViews() {
      const self = this;
      return [
        {
          zOrder: () => "top",
          renderer: () => ({
            draw(target) {
              if (!self._trade || !self._chart || !self._series || self._candles.length < 2) {
                return;
              }
              const tr = self._trade;
              const timeScale = self._chart.timeScale();
              const logicalRange = timeScale.getVisibleLogicalRange();
              if (!logicalRange) return;

              const idxToCssX = buildIndexToCssX(timeScale, logicalRange, self._candles);
              if (!idxToCssX) return;

              let entryIdx = -1;
              let exitIdx = -1;
              for (let i = 0; i < self._candles.length; i++) {
                const t = self._candles[i].time;
                if (t === tr.entry_ts) entryIdx = i;
                if (tr.exit_ts && t === tr.exit_ts) exitIdx = i;
              }
              if (entryIdx < 0 && exitIdx < 0) return;

              // Adjust stored B-ADJ price when viewing RAW mode
              let adjOff = 0;
              if (!state.useAdj && state.manifest && state.manifest.adj_segments) {
                const segs = state.manifest.adj_segments;
                adjOff = segs[0].offset;
                for (let k = 1; k < segs.length; k++) {
                  if (segs[k].start <= tr.entry_ts) adjOff = segs[k].offset;
                  else break;
                }
              }

              const ePx = tr.entry_price - adjOff;
              const xPx = tr.exit_price != null ? tr.exit_price - adjOff : null;
              const yEntryCss = self._series.priceToCoordinate(ePx);
              const yExitCss = xPx != null ? self._series.priceToCoordinate(xPx) : null;
              if (yEntryCss === null && yExitCss === null) return;

              const isWin = (tr.pnl_pt ?? 0) >= 0;
              const accent = isWin ? "#089981" : "#ec407a";
              const fillShade = isWin ? "rgba(8, 153, 129, 0.11)" : "rgba(236, 64, 122, 0.11)";

              target.useBitmapCoordinateSpace((scope) => {
                const ctx = scope.context;
                const hRatio = scope.horizontalPixelRatio;
                const vRatio = scope.verticalPixelRatio;

                ctx.save();

                const ex = entryIdx >= 0 ? idxToCssX(entryIdx) * hRatio : null;
                const ey = yEntryCss !== null ? yEntryCss * vRatio : null;
                const xx = exitIdx >= 0 ? idxToCssX(exitIdx) * hRatio : null;
                const xy = yExitCss !== null ? yExitCss * vRatio : null;

                // Shaded trade zone + connecting dashed line
                if (ex !== null && ey !== null && xx !== null && xy !== null) {
                  const leftX = Math.min(ex, xx);
                  const w = Math.max(2, Math.abs(xx - ex));
                  const topY = Math.min(ey, xy);
                  const h = Math.max(2, Math.abs(xy - ey));

                  ctx.fillStyle = fillShade;
                  ctx.fillRect(leftX, topY, w, h);

                  ctx.strokeStyle = accent;
                  ctx.lineWidth = Math.max(1.5, Math.round(vRatio * 1.2));
                  ctx.setLineDash([4 * hRatio, 3 * hRatio]);
                  ctx.beginPath();
                  ctx.moveTo(ex, ey);
                  ctx.lineTo(xx, xy);
                  ctx.stroke();
                  ctx.setLineDash([]);
                }

                // Entry marker ("L" or "S")
                const r = 7 * hRatio;
                ctx.font = `600 ${Math.round(9 * vRatio)}px -apple-system, BlinkMacSystemFont, sans-serif`;
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";

                if (ex !== null && ey !== null) {
                  ctx.fillStyle = "#0f0f0f";
                  ctx.strokeStyle = "#f7f7f7";
                  ctx.lineWidth = 1.6 * hRatio;
                  ctx.beginPath();
                  ctx.arc(ex, ey, r, 0, Math.PI * 2);
                  ctx.fill();
                  ctx.stroke();
                  ctx.fillStyle = "#f7f7f7";
                  ctx.fillText(tr.side === "short" ? "S" : "L", ex, ey + 0.5 * vRatio);
                }

                // Exit marker ("X")
                if (xx !== null && xy !== null) {
                  ctx.fillStyle = "#0f0f0f";
                  ctx.strokeStyle = accent;
                  ctx.lineWidth = 1.6 * hRatio;
                  ctx.beginPath();
                  ctx.arc(xx, xy, r, 0, Math.PI * 2);
                  ctx.fill();
                  ctx.stroke();
                  ctx.fillStyle = accent;
                  ctx.fillText("X", xx, xy + 0.5 * vRatio);
                }

                ctx.restore();
              });
            },
          }),
        },
      ];
    }
  }

  // 6. Chart-Anchored Freehand Brush & Emoji Sticker Primitive
  class DrawingOverlayPrimitive {
    constructor() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
      this._candles = [];
      this._strokes = [];
      this._emojis = [];
    }

    attached({ chart: c, series: s, requestUpdate }) {
      this._chart = c;
      this._series = s;
      this._requestUpdate = requestUpdate;
    }

    detached() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
    }

    setCandles(candles) {
      this._candles = candles;
      if (this._requestUpdate) this._requestUpdate();
    }

    setDrawings(strokes, emojis) {
      this._strokes = strokes;
      this._emojis = emojis;
      if (this._requestUpdate) this._requestUpdate();
    }

    requestRedraw() {
      if (this._requestUpdate) this._requestUpdate();
    }

    _tsToFracIdx(ts) {
      const c = this._candles;
      const n = c.length;
      if (n < 2) return null;
      const dtLast = Math.max(1, c[n - 1].time - c[n - 2].time);
      if (ts <= c[0].time) {
        const dtFirst = Math.max(1, c[1].time - c[0].time);
        return (ts - c[0].time) / dtFirst;
      }
      if (ts >= c[n - 1].time) {
        return n - 1 + (ts - c[n - 1].time) / dtLast;
      }
      let lo = 0;
      let hi = n - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (c[mid].time <= ts) lo = mid;
        else hi = mid;
      }
      const span = Math.max(1, c[hi].time - c[lo].time);
      return lo + (ts - c[lo].time) / span;
    }

    paneViews() {
      const self = this;
      return [
        {
          zOrder: () => "top",
          renderer: () => ({
            draw(target) {
              if (!self._chart || !self._series || self._candles.length < 2) return;
              if (self._strokes.length === 0 && self._emojis.length === 0) return;

              const timeScale = self._chart.timeScale();
              const logicalRange = timeScale.getVisibleLogicalRange();
              if (!logicalRange) return;
              const idxToCssX = buildIndexToCssX(timeScale, logicalRange, self._candles);
              if (!idxToCssX) return;

              target.useBitmapCoordinateSpace((scope) => {
                const ctx = scope.context;
                const hRatio = scope.horizontalPixelRatio;
                const vRatio = scope.verticalPixelRatio;

                ctx.save();
                ctx.lineCap = "round";
                ctx.lineJoin = "round";

                for (let s = 0; s < self._strokes.length; s++) {
                  const st = self._strokes[s];
                  const pts = st.points;
                  if (!pts || pts.length === 0) continue;
                  ctx.strokeStyle = st.color || "#e5ece7";
                  ctx.lineWidth = (st.width || 2) * hRatio;
                  ctx.beginPath();
                  let started = false;
                  for (let i = 0; i < pts.length; i++) {
                    const fIdx = self._tsToFracIdx(pts[i].ts);
                    if (fIdx === null) continue;
                    const yCss = self._series.priceToCoordinate(pts[i].price);
                    if (yCss === null) continue;
                    const x = idxToCssX(fIdx) * hRatio;
                    const y = yCss * vRatio;
                    if (!started) {
                      ctx.moveTo(x, y);
                      started = true;
                    } else {
                      ctx.lineTo(x, y);
                    }
                  }
                  if (started) {
                    if (pts.length === 1) {
                      const fIdx = self._tsToFracIdx(pts[0].ts);
                      const yCss = self._series.priceToCoordinate(pts[0].price);
                      if (fIdx !== null && yCss !== null) {
                        ctx.lineTo(idxToCssX(fIdx) * hRatio + 0.5, yCss * vRatio);
                      }
                    }
                    ctx.stroke();
                  }
                }

                if (self._emojis.length > 0) {
                  ctx.textAlign = "center";
                  ctx.textBaseline = "middle";
                  ctx.font = `${Math.round(21 * vRatio)}px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif`;
                  for (let i = 0; i < self._emojis.length; i++) {
                    const em = self._emojis[i];
                    const fIdx = self._tsToFracIdx(em.ts);
                    if (fIdx === null) continue;
                    const yCss = self._series.priceToCoordinate(em.price);
                    if (yCss === null) continue;
                    ctx.fillText(em.char, idxToCssX(fIdx) * hRatio, yCss * vRatio);
                  }
                }

                ctx.restore();
              });
            },
          }),
        },
      ];
    }
  }

  // 5.5 CISD + Swing SL + 1:3 R:R Overlay Primitive
  class CisdOverlayPrimitive {
    constructor() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
      this._candles = [];
      this._event = null;
    }

    attached({ chart: c, series: s, requestUpdate }) {
      this._chart = c;
      this._series = s;
      this._requestUpdate = requestUpdate;
    }

    detached() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
    }

    setCandles(candles) {
      this._candles = candles;
      if (this._requestUpdate) this._requestUpdate();
    }

    setEvent(ev) {
      this._event = ev;
      if (this._requestUpdate) this._requestUpdate();
    }

    paneViews() {
      const self = this;
      return [
        {
          zOrder: () => "top",
          renderer: () => ({
            draw(target) {
              const ev = self._event;
              if (!ev || !self._chart || !self._series || self._candles.length < 2) return;
              const timeScale = self._chart.timeScale();
              const logicalRange = timeScale.getVisibleLogicalRange();
              if (!logicalRange) return;
              const idxToCssX = buildIndexToCssX(timeScale, logicalRange, self._candles);
              if (!idxToCssX) return;

              // Find bar indices for runTs, entry ts, and maxTs (actual peak R bar)
              const targetEndTs = ev.maxTs || ev.hit3Ts;
              let runIdx = -1;
              let entryIdx = -1;
              let endIdx = -1;
              const c = self._candles;
              for (let i = 0; i < c.length; i++) {
                const t = c[i].time;
                if (runIdx < 0 && t >= ev.runTs) runIdx = i;
                if (entryIdx < 0 && t >= ev.ts) entryIdx = i;
                if (t <= targetEndTs) endIdx = i;
              }
              if (entryIdx < 0) return;
              if (runIdx < 0) runIdx = entryIdx;
              if (endIdx <= entryIdx) endIdx = Math.min(c.length - 1, entryIdx + 8);

              const adjOff = getAdjOffsetAt(ev.ts);
              const targetPx = ev.maxPx != null ? ev.maxPx : ev.tp3;
              const yCisd = self._series.priceToCoordinate(ev.lvl - adjOff);
              const yEntry = self._series.priceToCoordinate(ev.entry - adjOff);
              const ySl = self._series.priceToCoordinate(ev.sl - adjOff);
              const yTp = self._series.priceToCoordinate(targetPx - adjOff);
              if (yEntry === null || ySl === null || yTp === null) return;

              target.useBitmapCoordinateSpace((scope) => {
                const ctx = scope.context;
                const hRatio = scope.horizontalPixelRatio;
                const vRatio = scope.verticalPixelRatio;

                const xRun = idxToCssX(runIdx) * hRatio;
                const xEnt = idxToCssX(entryIdx) * hRatio;
                const xEnd = idxToCssX(endIdx) * hRatio;
                const boxW = Math.max(18 * hRatio, xEnd - xEnt);

                const ye = yEntry * vRatio;
                const ysl = ySl * vRatio;
                const ytp = yTp * vRatio;

                ctx.save();

                const riskTop = Math.min(ye, ysl);
                const riskH = Math.abs(ysl - ye);
                const rewTop = Math.min(ye, ytp);
                const rewH = Math.abs(ytp - ye);
                const borderW = Math.max(1.5, 1.5 * hRatio);

                // Risk zone (SL) & Actual Max-R Reward zone — high contrast over SVP & Session boxes
                ctx.fillStyle = "rgba(242, 54, 69, 0.24)";
                ctx.fillRect(xEnt, riskTop, boxW, riskH);
                ctx.strokeStyle = "rgba(255, 86, 98, 0.92)";
                ctx.lineWidth = borderW;
                ctx.strokeRect(xEnt, riskTop, boxW, riskH);

                ctx.fillStyle = "rgba(8, 153, 129, 0.24)";
                ctx.fillRect(xEnt, rewTop, boxW, rewH);
                ctx.strokeStyle = "rgba(32, 198, 168, 0.95)";
                ctx.lineWidth = borderW;
                ctx.strokeRect(xEnt, rewTop, boxW, rewH);

                // Crisp entry divider line
                ctx.strokeStyle = "rgba(240, 244, 242, 0.92)";
                ctx.lineWidth = borderW;
                ctx.beginPath();
                ctx.moveTo(xEnt, ye);
                ctx.lineTo(xEnt + boxW, ye);
                ctx.stroke();

                const drawTag = (text, x, y, textColor, borderColor) => {
                  ctx.font = `600 ${Math.round(10.5 * vRatio)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
                  const padX = 5 * hRatio;
                  const tagH = 16 * vRatio;
                  const tw = ctx.measureText(text).width;
                  const bx = x;
                  const by = y - tagH / 2;
                  ctx.fillStyle = "rgba(12, 15, 14, 0.92)";
                  ctx.fillRect(bx, by, tw + padX * 2, tagH);
                  ctx.strokeStyle = borderColor;
                  ctx.lineWidth = Math.max(1, hRatio);
                  ctx.strokeRect(bx, by, tw + padX * 2, tagH);
                  ctx.fillStyle = textColor;
                  ctx.textBaseline = "middle";
                  ctx.fillText(text, bx + padX, y + 0.5 * vRatio);
                };

                // CISD trigger level dashed line from run start to entry
                if (yCisd !== null) {
                  const yc = yCisd * vRatio;
                  ctx.strokeStyle = "#f3f4f6";
                  ctx.lineWidth = Math.max(1.5, 1.5 * hRatio);
                  ctx.setLineDash([5 * hRatio, 3 * hRatio]);
                  ctx.beginPath();
                  ctx.moveTo(xRun, yc);
                  ctx.lineTo(xEnt + 10 * hRatio, yc);
                  ctx.stroke();
                  ctx.setLineDash([]);
                  drawTag("CISD", xRun, yc - 10 * vRatio, "#f3f4f6", "rgba(243, 244, 246, 0.55)");
                }

                // SL & Max-R high-contrast badge labels
                const maxPt = Math.abs(targetPx - ev.entry);
                drawTag(
                  `SL -${ev.risk.toFixed(1)}pt`,
                  xEnt + boxW + 6 * hRatio,
                  ysl,
                  "#ff6b76",
                  "rgba(255, 86, 98, 0.85)"
                );
                drawTag(
                  `${ev.rr.toFixed(1)}R (+${maxPt.toFixed(0)}pt)`,
                  xEnt + boxW + 6 * hRatio,
                  ytp,
                  "#2ee6c5",
                  "rgba(32, 198, 168, 0.9)"
                );

                ctx.restore();
              });
            },
          }),
        },
      ];
    }
  }

  // Attach in back-to-front order: Session Boxes -> Day Separator -> Session Volume Profile -> VA Pattern -> Trade Overlay -> CISD -> Drawings
  const sessionBoxes = new SessionBoxPrimitive();
  candleSeries.attachPrimitive(sessionBoxes);

  const daySeparator = new DaySeparatorPrimitive();
  candleSeries.attachPrimitive(daySeparator);

  const svpPrimitive = new SessionVolumeProfilePrimitive();
  candleSeries.attachPrimitive(svpPrimitive);

  const patternHighlight = new VaPatternHighlightPrimitive();
  candleSeries.attachPrimitive(patternHighlight);

  const tradeOverlay = new TradeOverlayPrimitive();
  candleSeries.attachPrimitive(tradeOverlay);

  const cisdOverlay = new CisdOverlayPrimitive();
  candleSeries.attachPrimitive(cisdOverlay);

  const drawingOverlay = new DrawingOverlayPrimitive();
  candleSeries.attachPrimitive(drawingOverlay);

  const resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const { width, height } = entry.contentRect;
      chart.applyOptions({ width, height });
    }
  });
  resizeObserver.observe(elChart);

  // Decode 28-byte little-endian binary chunk into candles + emas
  function decodeChunk(buffer) {
    const u32 = new Uint32Array(buffer);
    const i32 = new Int32Array(buffer);
    const count = Math.floor(u32.length / FIELDS_PER_BAR);
    const candles = new Array(count);
    const emas = new Array(count);

    for (let i = 0; i < count; i++) {
      const base = i * FIELDS_PER_BAR;
      const time = u32[base];
      candles[i] = {
        time,
        open: i32[base + 1] * 0.01,
        high: i32[base + 2] * 0.01,
        low: i32[base + 3] * 0.01,
        close: i32[base + 4] * 0.01,
        volume: u32[base + 5],
      };
      emas[i] = {
        time,
        value: i32[base + 6] * 0.01,
      };
    }
    return { candles, emas };
  }

  function setLoading(flag) {
    state.loading = flag;
    elLoading.classList.toggle("hidden", !flag);
  }

  async function fetchChunk(chunkIdx) {
    const info = state.manifest.chunks[chunkIdx];
    const isTail = chunkIdx >= state.manifest.chunks.length - 2;
    const url = isTail
      ? `/data/${info.file}?v=${state.manifest.end_time}`
      : `/data/${info.file}`;
    const res = await fetch(url, isTail ? { cache: "no-store" } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${info.file}`);
    const buf = await res.arrayBuffer();
    return decodeChunk(buf);
  }

  // Build display series according to B-ADJ toggle using manifest.adj_segments
  function buildDisplaySeries(adjCandles, adjEmas, useAdj) {
    if (useAdj || !state.manifest || !state.manifest.adj_segments) {
      return { candles: adjCandles, emas: adjEmas };
    }
    const segs = state.manifest.adj_segments;
    const n = adjCandles.length;
    const candles = new Array(n);
    const emas = new Array(n);
    let segIdx = 0;

    for (let i = 0; i < n; i++) {
      const c = adjCandles[i];
      const t = c.time;
      while (segIdx + 1 < segs.length && segs[segIdx + 1].start <= t) {
        segIdx++;
      }
      const off = segs[segIdx].offset;
      if (off === 0) {
        candles[i] = c;
        emas[i] = adjEmas[i];
      } else {
        candles[i] = {
          time: t,
          open: Math.round((c.open - off) * 100) / 100,
          high: Math.round((c.high - off) * 100) / 100,
          low: Math.round((c.low - off) * 100) / 100,
          close: Math.round((c.close - off) * 100) / 100,
          volume: c.volume,
        };
        emas[i] = {
          time: t,
          value: Math.round((adjEmas[i].value - off) * 100) / 100,
        };
      }
    }
    return { candles, emas };
  }

  async function fetchHtfBin(filename) {
    const ver = state.manifest ? state.manifest.end_time : Date.now();
    const res = await fetch(`/data/${filename}?v=${ver}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${filename}`);
    return decodeChunk(await res.arrayBuffer());
  }

  function computeEma20(candles) {
    const n = candles.length;
    const emas = new Array(n);
    if (n === 0) return emas;
    const alpha = 2 / 21;
    let prev = candles[0].close;
    for (let i = 0; i < n; i++) {
      prev = i === 0 ? candles[0].close : candles[i].close * alpha + prev * (1 - alpha);
      emas[i] = { time: candles[i].time, value: Math.round(prev * 100) / 100 };
    }
    return emas;
  }

  function aggregateBarsBySec(candles, emas, bucketSec, recomputeEma = false) {
    const outC = [];
    const outE = [];
    let cur = null;
    let curEma = null;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const b = Math.floor(c.time / bucketSec) * bucketSec;
      if (!cur || cur.time !== b) {
        if (cur) {
          outC.push(cur);
          if (!recomputeEma) outE.push({ time: cur.time, value: curEma });
        }
        cur = {
          time: b,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        };
      } else {
        if (c.high > cur.high) cur.high = c.high;
        if (c.low < cur.low) cur.low = c.low;
        cur.close = c.close;
        cur.volume += c.volume;
      }
      if (!recomputeEma && emas && emas[i]) curEma = emas[i].value;
    }
    if (cur) {
      outC.push(cur);
      if (!recomputeEma) outE.push({ time: cur.time, value: curEma ?? cur.close });
    }
    return { candles: outC, emas: recomputeEma ? computeEma20(outC) : outE };
  }

  function aggregate1dToPeriod(d1Candles, period) {
    const outC = [];
    let cur = null;
    for (let i = 0; i < d1Candles.length; i++) {
      const c = d1Candles[i];
      const dt = new Date(c.time * 1000);
      let keySec;
      if (period === "1w") {
        const dow = (dt.getUTCDay() + 6) % 7; // Monday = 0
        keySec = Math.floor(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate() - dow) / 1000);
      } else {
        keySec = Math.floor(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), 1) / 1000);
      }
      if (!cur || cur.time !== keySec) {
        if (cur) outC.push(cur);
        cur = {
          time: keySec,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        };
      } else {
        if (c.high > cur.high) cur.high = c.high;
        if (c.low < cur.low) cur.low = c.low;
        cur.close = c.close;
        cur.volume += c.volume;
      }
    }
    if (cur) outC.push(cur);
    return { candles: outC, emas: computeEma20(outC) };
  }

  function getActiveTfAdjData() {
    const tf = state.timeframe;
    if (tf === "1m") return { candles: state.adjCandles, emas: state.adjEmas };
    if (tf === "5m") return aggregateBarsBySec(state.adjCandles, state.adjEmas, 300, false);
    if (tf === "15m") return aggregateBarsBySec(state.adjCandles, state.adjEmas, 900, false);
    if (tf === "1h" && state.htf1h) return state.htf1h;
    if (tf === "4h" && state.htf1h) return aggregateBarsBySec(state.htf1h.candles, null, 14400, true);
    if (tf === "1d" && state.htf1d) return state.htf1d;
    if (tf === "1w" && state.htf1d) return aggregate1dToPeriod(state.htf1d.candles, "1w");
    if (tf === "1M" && state.htf1d) return aggregate1dToPeriod(state.htf1d.candles, "1M");
    return { candles: state.adjCandles, emas: state.adjEmas };
  }

  function syncOverlayVisibilityForTf() {
    const allowIntraday = INTRADAY_TFS.has(state.timeframe);
    sessionBoxes.setVisible(allowIntraday && state.showSession);
    svpPrimitive.setVisible(allowIntraday && state.showSvp);
    const btnSvp = document.getElementById("toggle-svp");
    const btnSess = document.getElementById("toggle-session");
    if (btnSvp) btnSvp.classList.toggle("tf-hidden-ind", !allowIntraday);
    if (btnSess) btnSess.classList.toggle("tf-hidden-ind", !allowIntraday);
  }

  function renderAllSeries() {
    const src = getActiveTfAdjData();
    const built = buildDisplaySeries(src.candles, src.emas, state.useAdj);
    state.candles = built.candles;
    state.emas = built.emas;

    const allowIntraday = INTRADAY_TFS.has(state.timeframe);
    candleSeries.setData(state.candles);
    emaSeries.setData(state.emas);
    sessionBoxes.setCandles(allowIntraday ? state.candles : []);
    daySeparator.setCandles(allowIntraday ? state.candles : []);
    svpPrimitive.setCandles(allowIntraday ? state.candles : []);
    patternHighlight.setCandles(state.timeframe === "1m" ? state.candles : []);
    tradeOverlay.setCandles(allowIntraday ? state.candles : []);
    cisdOverlay.setCandles(allowIntraday ? state.candles : []);
    drawingOverlay.setCandles(state.candles);
    syncOverlayVisibilityForTf();
  }

  async function switchTimeframe(tf, frameView = true) {
    if (!tf || state.timeframe === tf) return;
    state.timeframe = tf;

    const tfGroup = document.getElementById("tf-group");
    if (tfGroup) {
      tfGroup.querySelectorAll(".tf-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.tf === tf);
      });
    }

    setLoading(true);
    try {
      if ((tf === "5m" && state.adjCandles.length < 15000) || (tf === "15m" && state.adjCandles.length < 35000)) {
        const minBars = tf === "15m" ? 35000 : 15000;
        while (state.loadedStartChunk > 0 && state.adjCandles.length < minBars) {
          const targetChunk = state.loadedStartChunk - 1;
          const { candles, emas } = await fetchChunk(targetChunk);
          state.loadedStartChunk = targetChunk;
          state.adjCandles = candles.concat(state.adjCandles);
          state.adjEmas = emas.concat(state.adjEmas);
        }
      } else if ((tf === "1h" || tf === "4h") && !state.htf1h) {
        state.htf1h = await fetchHtfBin("htf_1h.bin");
      } else if ((tf === "1d" || tf === "1w" || tf === "1M") && !state.htf1d) {
        state.htf1d = await fetchHtfBin("htf_1d.bin");
      }

      chart.applyOptions({
        timeScale: { timeVisible: !DATE_ONLY_TFS.has(tf) },
      });
      renderAllSeries();

      if (frameView && state.candles.length > 0) {
        if (tf === "1m") {
          focusLastCompletedSession();
        } else {
          const n = state.candles.length;
          const spanMap = { "5m": 200, "15m": 160, "1h": 150, "4h": 140, "1d": 130, "1w": 120, "1M": n };
          const span = Math.min(n, spanMap[tf] || 150);
          chart.priceScale("right").applyOptions({
            autoScale: true,
            scaleMargins: { top: 0.16, bottom: 0.16 },
          });
          chart.timeScale().setVisibleLogicalRange({
            from: Math.max(-2, n - span),
            to: n + Math.max(4, Math.round(span * 0.08)),
          });
        }
      }
    } catch (err) {
      console.error(`Failed to switch timeframe to ${tf}:`, err);
    } finally {
      setLoading(false);
    }
  }

  // Frame the latest ~1800 1m bars (~30h) right up to the newest candle with clean right-side breathing room
  function focusLastCompletedSession() {
    const candles = state.candles;
    if (!candles || candles.length === 0) return;

    const n = candles.length;
    const visibleBars = Math.min(n, 1800);
    const rightPad = Math.max(24, Math.round(visibleBars * 0.12));

    chart.priceScale("right").applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.14, bottom: 0.14 },
    });
    chart.timeScale().setVisibleLogicalRange({
      from: Math.max(0, n - visibleBars),
      to: n - 1 + rightPad,
    });
  }

  async function loadInitial() {
    if (state.loading) return;
    setLoading(true);
    try {
      const res = await fetch(`/data/manifest.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status} for manifest.json`);
      state.manifest = await res.json();

      const lastChunk = state.manifest.chunks.length - 1;
      if (lastChunk < 0) return;

      let idx = lastChunk;
      let allCandles = [];
      let allEmas = [];
      while (idx >= 0 && allCandles.length < 5000) {
        const { candles, emas } = await fetchChunk(idx);
        allCandles = candles.concat(allCandles);
        allEmas = emas.concat(allEmas);
        idx -= 1;
      }

      state.loadedStartChunk = idx + 1;
      state.loadedEndChunk = lastChunk;
      state.adjCandles = allCandles;
      state.adjEmas = allEmas;

      // Merge latest tail bars before first render so chart doesn't jump after 2.5s
      await pollLatestBars(true);

      renderAllSeries();
      focusLastCompletedSession();
      updateLastDateLabel();

      if (!autoPollTimer && !autoPollDisabled) {
        autoPollTimer = setInterval(() => pollLatestBars(false), 60_000);
      }
    } catch (err) {
      console.error("Failed to load initial chart data:", err);
    } finally {
      setLoading(false);
    }
  }

  async function loadMoreLeft() {
    if (state.loading || state.loadedStartChunk <= 0) return;
    setLoading(true);
    try {
      const logicalRange = chart.timeScale().getVisibleLogicalRange();
      const targetChunk = state.loadedStartChunk - 1;
      const { candles, emas } = await fetchChunk(targetChunk);
      state.loadedStartChunk = targetChunk;

      if (candles.length === 0) return;

      const prevDisplayLen = state.candles.length;
      state.adjCandles = candles.concat(state.adjCandles);
      state.adjEmas = emas.concat(state.adjEmas);

      renderAllSeries();

      const addedDisplay = state.candles.length - prevDisplayLen;
      if (logicalRange) {
        chart.timeScale().setVisibleLogicalRange({
          from: logicalRange.from + addedDisplay,
          to: logicalRange.to + addedDisplay,
        });
      }
    } catch (err) {
      console.error("Failed to load older chunk:", err);
    } finally {
      setLoading(false);
    }
  }

  async function loadMoreRight() {
    if (
      state.loading ||
      !state.manifest ||
      state.loadedEndChunk >= state.manifest.chunks.length - 1
    ) {
      return;
    }
    setLoading(true);
    try {
      const logicalRange = chart.timeScale().getVisibleLogicalRange();
      const targetChunk = state.loadedEndChunk + 1;
      const { candles, emas } = await fetchChunk(targetChunk);
      state.loadedEndChunk = targetChunk;

      if (candles.length === 0) return;

      state.adjCandles = state.adjCandles.concat(candles);
      state.adjEmas = state.adjEmas.concat(emas);

      renderAllSeries();

      if (logicalRange) {
        chart.timeScale().setVisibleLogicalRange(logicalRange);
      }
    } catch (err) {
      console.error("Failed to load newer chunk:", err);
    } finally {
      setLoading(false);
    }
  }

  // Jump to any historical trading day (loads only needed 1-2 chunks, frames 1 or 2 days)
  async function jumpToTradingDay(dateStr, chunkHint, showNextDay = true) {
    if (!state.manifest) return;
    const totalChunks = state.manifest.chunks.length;
    const c0 = Math.max(0, Math.min(totalChunks - 1, chunkHint));
    const c1 = Math.min(totalChunks - 1, c0 + 1);

    const alreadyLoaded = c0 >= state.loadedStartChunk && c1 <= state.loadedEndChunk;
    if (!alreadyLoaded) {
      setLoading(true);
      try {
        let allCandles = [];
        let allEmas = [];
        for (let ci = c0; ci <= c1; ci++) {
          const { candles, emas } = await fetchChunk(ci);
          allCandles = allCandles.concat(candles);
          allEmas = allEmas.concat(emas);
        }
        state.loadedStartChunk = c0;
        state.loadedEndChunk = c1;
        state.adjCandles = allCandles;
        state.adjEmas = allEmas;
        renderAllSeries();
      } finally {
        setLoading(false);
      }
    }

    const candles = state.candles;
    let tStart = -1;
    let tEnd = -1;
    let nextDayKey = null;
    let nEnd = -1;

    for (let i = 0; i < candles.length; i++) {
      const dk = getTradingDayKey(candles[i].time);
      if (dk === dateStr) {
        if (tStart < 0) tStart = i;
        tEnd = i;
      } else if (tEnd >= 0 && showNextDay) {
        if (nextDayKey === null) nextDayKey = dk;
        if (dk === nextDayKey) nEnd = i;
        else break;
      }
    }

    if (tStart < 0) return;
    const endIdx = showNextDay && nEnd > tEnd ? nEnd : tEnd;
    const len = endIdx - tStart + 1;

    // Account for left slide-over drawer so the framed chart centers cleanly in the unobstructed right area
    const priceAxisW = 68;
    const plotW = Math.max(300, elChart.clientWidth - priceAxisW);
    const drawerOpen = sideDrawer && sideDrawer.classList.contains("open");
    const drawerW = drawerOpen ? sideDrawer.offsetWidth : 0;
    const visibleW = Math.max(160, plotW - drawerW);

    const targetPx = visibleW * 0.84;
    const barPx = targetPx / len;
    const sideMarginPx = visibleW * 0.08;
    const padLeft = (drawerW + sideMarginPx) / barPx;
    const padRight = sideMarginPx / barPx;

    chart.priceScale("right").applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.20, bottom: 0.20 },
    });
    chart.timeScale().setVisibleLogicalRange({
      from: tStart - padLeft,
      to: endIdx + padRight,
    });
  }

  // Bottom bar toggles: EMA, SVP, Session, B-ADJ
  const elTfGroup = document.getElementById("tf-group");
  if (elTfGroup) {
    elTfGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-tf]");
      if (!btn) return;
      switchTimeframe(btn.dataset.tf, true);
    });
  }

  document.getElementById("toggle-ema").addEventListener("click", (e) => {
    state.showEma = !state.showEma;
    e.currentTarget.classList.toggle("active", state.showEma);
    emaSeries.applyOptions({ visible: state.showEma });
  });

  document.getElementById("toggle-svp").addEventListener("click", (e) => {
    state.showSvp = !state.showSvp;
    e.currentTarget.classList.toggle("active", state.showSvp);
    syncOverlayVisibilityForTf();
  });

  document.getElementById("toggle-session").addEventListener("click", (e) => {
    state.showSession = !state.showSession;
    e.currentTarget.classList.toggle("active", state.showSession);
    syncOverlayVisibilityForTf();
  });

  document.getElementById("toggle-adj").addEventListener("click", (e) => {
    const logicalRange = chart.timeScale().getVisibleLogicalRange();
    state.useAdj = !state.useAdj;
    e.currentTarget.classList.toggle("active", state.useAdj);
    renderAllSeries();
    if (logicalRange) {
      chart.timeScale().setVisibleLogicalRange(logicalRange);
    }
    chart.priceScale("right").applyOptions({ autoScale: true });
  });

  chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    if (!range || state.loading || state.candles.length === 0) return;
    if (!INTRADAY_TFS.has(state.timeframe)) return;
    const thresh = state.timeframe === "1m" ? LOAD_THRESHOLD : 120;
    if (range.from < thresh && state.loadedStartChunk > 0) {
      loadMoreLeft();
    } else if (
      state.manifest &&
      range.to > state.candles.length - thresh &&
      state.loadedEndChunk < state.manifest.chunks.length - 1
    ) {
      loadMoreRight();
    }
  });

  // Live Seoul (KST) & New York (ET) clocks in top bar
  const elClockKst = document.getElementById("clock-kst");
  const elClockNyc = document.getElementById("clock-nyc");
  if (elClockKst && elClockNyc) {
    const kstClockFmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Seoul",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const nycClockFmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const updateClocks = () => {
      const now = new Date();
      elClockKst.textContent = kstClockFmt.format(now);
      elClockNyc.textContent = nycClockFmt.format(now);
    };
    updateClocks();
    setInterval(updateClocks, 1000);
  }

  // Supabase Auth & Login modal
  const prkmnCfg = window.PRKMN_CONFIG || {};
  const supabaseClient =
    window.supabase && prkmnCfg.supabaseUrl && prkmnCfg.supabaseAnonKey
      ? window.supabase.createClient(prkmnCfg.supabaseUrl, prkmnCfg.supabaseAnonKey)
      : null;

  let currentUser = null;
  let onAuthReadyCallback = null;
  let authMode = "login"; // "login" | "signup"

  function getCurrentUserIdName() {
    if (!currentUser || !currentUser.email) return "";
    return currentUser.email.split("@")[0];
  }

  const btnLogin = document.getElementById("btn-login");
  const loginModal = document.getElementById("login-modal");
  const loginClose = document.getElementById("login-close");
  const loginForm = document.getElementById("login-form");
  const loginEmail = document.getElementById("login-email");
  const loginPassword = document.getElementById("login-password");
  const loginStatus = document.getElementById("login-status");
  const authModeTabs = document.getElementById("auth-mode-tabs");
  const loginSubmitBtn = document.getElementById("login-submit-btn");

  function setAuthMode(mode) {
    authMode = mode === "signup" ? "signup" : "login";
    if (authModeTabs) {
      authModeTabs.querySelectorAll(".auth-tab").forEach((t) => {
        t.classList.toggle("active", t.dataset.mode === authMode);
      });
    }
    if (loginSubmitBtn) {
      loginSubmitBtn.textContent = authMode === "signup" ? "회원가입" : "로그인";
    }
    if (loginStatus) loginStatus.textContent = "";
  }

  if (authModeTabs) {
    authModeTabs.addEventListener("click", (e) => {
      const btn = e.target.closest(".auth-tab[data-mode]");
      if (!btn) return;
      setAuthMode(btn.dataset.mode);
    });
  }

  const elOptAccountRow = document.getElementById("opt-account-row");
  const elOptUserId = document.getElementById("opt-user-id");
  const elBtnDeleteAccount = document.getElementById("btn-delete-account");
  const elOptAccountStatus = document.getElementById("opt-account-status");

  function updateAuthUI() {
    if (btnLogin) {
      if (currentUser) {
        const idName = getCurrentUserIdName();
        btnLogin.textContent = "로그아웃";
        btnLogin.title = idName || "로그인됨";
        btnLogin.classList.add("logged-in");
      } else {
        btnLogin.textContent = "로그인";
        btnLogin.title = "";
        btnLogin.classList.remove("logged-in");
      }
    }
    if (elOptAccountRow) {
      elOptAccountRow.classList.toggle("hidden", !currentUser);
    }
    if (elOptUserId) {
      elOptUserId.textContent = getCurrentUserIdName();
    }
    if (elOptAccountStatus && !currentUser) {
      elOptAccountStatus.textContent = "";
    }
    if (typeof syncBoardAuthInputs === "function") syncBoardAuthInputs();
  }

  if (elBtnDeleteAccount) {
    elBtnDeleteAccount.addEventListener("click", async () => {
      if (!supabaseClient || !currentUser) return;
      const confirmed = window.confirm(
        "정말 회원탈퇴하시겠습니까?\n작성한 게시글을 모두 삭제해야 탈퇴할 수 있으며, 저장된 매매 기록도 함께 삭제됩니다."
      );
      if (!confirmed) return;
      elBtnDeleteAccount.disabled = true;
      if (elOptAccountStatus) elOptAccountStatus.textContent = "처리 중…";
      try {
        const { error } = await supabaseClient.rpc("delete_my_account");
        if (error) {
          if (elOptAccountStatus) elOptAccountStatus.textContent = error.message;
          return;
        }
        await supabaseClient.auth.signOut();
        currentUser = null;
        updateAuthUI();
        if (onAuthReadyCallback) onAuthReadyCallback(null);
        if (elOptAccountStatus) elOptAccountStatus.textContent = "회원탈퇴가 완료되었습니다.";
      } catch (err) {
        if (elOptAccountStatus) elOptAccountStatus.textContent = "회원탈퇴 중 오류가 발생했습니다.";
      } finally {
        elBtnDeleteAccount.disabled = false;
      }
    });
  }

  function openLoginModal() {
    if (!loginModal) return;
    setAuthMode("login");
    loginModal.classList.remove("hidden");
    if (loginEmail) loginEmail.focus();
  }

  function closeLoginModal() {
    if (!loginModal) return;
    loginModal.classList.add("hidden");
  }

  if (btnLogin) {
    btnLogin.addEventListener("click", async () => {
      if (currentUser && supabaseClient) {
        await supabaseClient.auth.signOut();
        currentUser = null;
        updateAuthUI();
        if (onAuthReadyCallback) onAuthReadyCallback(null);
      } else {
        openLoginModal();
      }
    });
  }
  if (loginClose) loginClose.addEventListener("click", closeLoginModal);
  if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!supabaseClient) {
        if (loginStatus) loginStatus.textContent = "public/config.js에 Supabase URL과 Key를 입력하세요.";
        return;
      }
      const rawId = loginEmail ? loginEmail.value.trim() : "";
      const password = loginPassword ? loginPassword.value : "";
      if (!rawId || !password) {
        if (loginStatus) loginStatus.textContent = "아이디와 비밀번호를 입력해주세요.";
        return;
      }
      if (rawId.includes("@")) {
        if (loginStatus) loginStatus.textContent = "이메일이 아닌 아이디만 입력해주세요.";
        return;
      }
      if (!/^[a-zA-Z0-9._-]{2,20}$/.test(rawId)) {
        if (loginStatus) loginStatus.textContent = "아이디는 영문, 숫자, ._-(2~20자)만 가능합니다.";
        return;
      }
      if (authMode === "signup" && password.length < 6) {
        if (loginStatus) loginStatus.textContent = "비밀번호는 6자 이상 입력해주세요.";
        return;
      }

      const email = `${rawId.toLowerCase()}@prkmn.local`;
      if (loginSubmitBtn) loginSubmitBtn.disabled = true;
      if (loginStatus) loginStatus.textContent = authMode === "signup" ? "가입 중…" : "로그인 중…";
      try {
        if (authMode === "signup") {
          const { data, error } = await supabaseClient.auth.signUp({ email, password });
          if (error) {
            if (loginStatus) {
              loginStatus.textContent = /already/i.test(error.message)
                ? "이미 사용 중인 아이디입니다."
                : error.message;
            }
            return;
          }
          if (data && data.session && data.user) {
            currentUser = data.user;
            if (loginPassword) loginPassword.value = "";
            updateAuthUI();
            closeLoginModal();
            if (onAuthReadyCallback) onAuthReadyCallback(currentUser);
          } else {
            if (loginStatus) loginStatus.textContent = "가입 완료! 이제 로그인해주세요.";
            setAuthMode("login");
          }
          return;
        }

        const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
        if (error) {
          if (loginStatus) {
            loginStatus.textContent =
              error.message === "Invalid login credentials"
                ? "아이디 또는 비밀번호가 올바르지 않습니다."
                : error.message;
          }
          return;
        }
        currentUser = data.user || null;
        if (loginPassword) loginPassword.value = "";
        updateAuthUI();
        closeLoginModal();
        if (onAuthReadyCallback) onAuthReadyCallback(currentUser);
      } catch (err) {
        if (loginStatus) loginStatus.textContent = "요청 처리 중 오류가 발생했습니다.";
      } finally {
        if (loginSubmitBtn) loginSubmitBtn.disabled = false;
      }
    });
  }

  // Left sidebar & slide-over drawer (Chart / Search / Trades / News / Option)
  const navChart = document.getElementById("nav-chart");
  const navButtons = {
    search: document.getElementById("nav-search"),
    cisd: document.getElementById("nav-cisd"),
    trades: document.getElementById("nav-trades"),
    news: document.getElementById("nav-news"),
    board: document.getElementById("nav-board"),
    option: document.getElementById("nav-option"),
  };
  const panelViews = {
    search: document.getElementById("panel-search"),
    cisd: document.getElementById("panel-cisd"),
    trades: document.getElementById("panel-trades"),
    news: document.getElementById("panel-news"),
    board: document.getElementById("panel-board"),
    option: document.getElementById("panel-option"),
  };
  const WIDE_PANELS = new Set(["trades"]);
  const sideDrawer = document.getElementById("side-drawer");

  let activePanel = null; // null | "search" | "trades" | "news" | "option"

  // Option panel: latest data timestamp
  const elOptLastDate = document.getElementById("opt-last-date");

  function updateLastDateLabel() {
    if (!elOptLastDate) return;
    if (state.adjCandles.length > 0) {
      elOptLastDate.textContent = formatCrosshairTime(
        state.adjCandles[state.adjCandles.length - 1].time
      );
    } else if (state.manifest && state.manifest.end_time) {
      elOptLastDate.textContent = formatCrosshairTime(state.manifest.end_time);
    }
  }

  // Auto-poll Databento every 60 seconds and append new 1m bars seamlessly
  let autoPollTimer = null;
  let autoPollDisabled = false;
  let pollingNow = false;

  async function pollLatestBars(isBoot = false) {
    if (autoPollDisabled || pollingNow || (!isBoot && state.loading) || !state.manifest) return;
    // Pause polling while browser tab is hidden to avoid unnecessary API usage
    if (!isBoot && document.hidden) return;
    // Only poll when viewing the latest loaded tail chunk
    if (state.loadedEndChunk < state.manifest.chunks.length - 1) return;
    if (state.adjCandles.length === 0) return;

    pollingNow = true;
    try {
      const lastBar = state.adjCandles[state.adjCandles.length - 1];
      const res = await fetch(`/api/poll?since=${lastBar.time}`, { cache: "no-store" });
      if (res.status === 404 || res.status === 405) {
        // Static-only host without /api/poll: stop polling silently
        autoPollDisabled = true;
        if (autoPollTimer) clearInterval(autoPollTimer);
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (!data.ok || !Array.isArray(data.bars) || data.bars.length === 0) return;

      // Smoothly extend 1h 20 EMA from previous EMA value
      const alpha1m = 2 / (20 * 60 + 1);
      let prevEma =
        state.adjEmas.length > 0
          ? state.adjEmas[state.adjEmas.length - 1].value
          : lastBar.close;

      let appended = false;
      for (const b of data.bars) {
        if (b.t <= state.adjCandles[state.adjCandles.length - 1].time) continue;
        const candle = {
          time: b.t,
          open: b.o,
          high: b.h,
          low: b.l,
          close: b.c,
          volume: b.v,
        };
        prevEma = Math.round((alpha1m * b.c + (1 - alpha1m) * prevEma) * 100) / 100;
        const emaPt = { time: b.t, value: prevEma };

        state.adjCandles.push(candle);
        state.adjEmas.push(emaPt);
        if (!isBoot && state.timeframe === "1m") {
          if (state.candles !== state.adjCandles) {
            state.candles.push(candle);
            state.emas.push(emaPt);
          }
          candleSeries.update(candle);
          emaSeries.update(emaPt);
        }
        appended = true;
      }

      if (appended && !isBoot) {
        if (state.timeframe === "1m") {
          sessionBoxes.setCandles(state.candles);
          daySeparator.setCandles(state.candles);
          svpPrimitive.setCandles(state.candles);
          patternHighlight.setCandles(state.candles);
        } else if (INTRADAY_TFS.has(state.timeframe)) {
          renderAllSeries();
        }
        updateLastDateLabel();
      }
    } catch (_) {
      // Ignore transient network errors; retry on next 60s tick
    } finally {
      pollingNow = false;
    }
  }

  // Immediately catch up missed bars when returning to the tab
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollLatestBars(false);
  });

  function setDrawerState(panelId) {
    activePanel = panelId;
    const isOpen = panelId !== null;
    if (sideDrawer) {
      if (isOpen) {
        const boardExpanded = panelId === "board" && elBoardPaneMain && !elBoardPaneMain.classList.contains("collapsed");
        sideDrawer.classList.toggle("medium", panelId === "search" || panelId === "cisd");
        sideDrawer.classList.toggle("wide", WIDE_PANELS.has(panelId));
        sideDrawer.classList.toggle("board-list-only", panelId === "board" && !boardExpanded);
        sideDrawer.classList.toggle("board-split", boardExpanded);
      }
      sideDrawer.classList.toggle("open", isOpen);
      sideDrawer.setAttribute("aria-hidden", isOpen ? "false" : "true");
    }
    for (const [id, el] of Object.entries(panelViews)) {
      if (el) el.classList.toggle("hidden", panelId !== id);
    }
    if (navChart) navChart.classList.toggle("active", panelId === null);
    for (const [id, btn] of Object.entries(navButtons)) {
      if (btn) btn.classList.toggle("active", panelId === id);
    }
    if (panelId === "search") {
      ensurePatternData();
    } else if (panelId === "cisd") {
      ensureCisdData();
    } else if (panelId === "news") {
      ensureNewsData();
    } else if (panelId === "trades") {
      renderTradesList();
    } else if (panelId === "board") {
      loadBoardPosts();
    }
    if (panelId !== "trades") {
      stopTradePicking();
    }
  }

  function togglePanel(panelId) {
    setDrawerState(activePanel === panelId ? null : panelId);
  }

  if (navChart) navChart.addEventListener("click", () => setDrawerState(null));
  for (const [id, btn] of Object.entries(navButtons)) {
    if (btn) btn.addEventListener("click", () => togglePanel(id));
  }

  // Shell interactions inside Trades panel
  document.querySelectorAll(".seg-group").forEach((group) => {
    group.addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      group.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
    });
  });

  // =========================================================================
  // News Panel (Level 3 High Impact Today & Upcoming Economic Calendar)
  // =========================================================================
  const newsState = {
    events: null,
    ccy: "all", // "all" | "USD"
    loadedAt: 0,
  };

  const elNewsList = document.getElementById("news-list");
  const elNewsCcyGroup = document.getElementById("news-ccy-group");
  const KST_DAY_NAMES = ["일", "월", "화", "수", "목", "금", "토"];

  function getKstDateKey(unixSec) {
    const p = formatDateParts(unixSec);
    return `${p.year}-${p.month}-${p.day}`;
  }

  function formatKstDayHeader(dateKey) {
    const d = new Date(`${dateKey}T00:00:00+09:00`);
    const dow = KST_DAY_NAMES[d.getDay()];
    return `${dateKey.slice(5)} (${dow})`;
  }

  function formatEta(unixSec, nowSec) {
    const diff = unixSec - nowSec;
    if (diff <= 0) return { text: "발표됨", soon: false, passed: true };
    const mins = Math.floor(diff / 60);
    if (mins < 60) return { text: `${mins}분 후`, soon: true, passed: false };
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    if (hrs < 24) {
      return {
        text: remM > 0 ? `${hrs}시간 ${remM}분 후` : `${hrs}시간 후`,
        soon: hrs < 2,
        passed: false,
      };
    }
    const days = Math.floor(hrs / 24);
    return { text: `${days}일 후`, soon: false, passed: false };
  }

  function buildNewsItemEl(ev, nowSec) {
    const p = formatDateParts(ev.ts);
    const eta = formatEta(ev.ts, nowSec);
    const el = document.createElement("div");
    el.className = "news-item" + (eta.passed ? " passed" : "");

    const vals = [];
    if (ev.forecast) vals.push(`예측 ${escapeHtml(ev.forecast)}`);
    if (ev.previous) vals.push(`이전 ${escapeHtml(ev.previous)}`);

    el.innerHTML = `
      <div class="news-item-top">
        <span class="news-time mono">${p.hour}:${p.minute}</span>
        <span class="news-ccy${ev.country === "USD" ? " usd" : ""}">${escapeHtml(ev.country)}</span>
        <span class="news-eta${eta.soon ? " soon" : ""}">${escapeHtml(eta.text)}</span>
      </div>
      <div class="news-title">${escapeHtml(ev.title)}</div>
      ${vals.length > 0 ? `<div class="news-vals mono">${vals.map((v) => `<span>${v}</span>`).join("")}</div>` : ""}
    `;
    return el;
  }

  function renderNewsList() {
    if (!elNewsList) return;
    if (!newsState.events) {
      elNewsList.innerHTML = '<div class="empty-state">뉴스 일정을 불러오는 중…</div>';
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const todayKey = getKstDateKey(nowSec);

    const filtered = newsState.events.filter((ev) => {
      if (newsState.ccy !== "all" && ev.country !== newsState.ccy) return false;
      return true;
    });

    const todayEvents = [];
    const upcomingByDay = new Map();

    for (const ev of filtered) {
      const dk = getKstDateKey(ev.ts);
      if (dk === todayKey) {
        todayEvents.push(ev);
      } else if (dk > todayKey) {
        if (!upcomingByDay.has(dk)) upcomingByDay.set(dk, []);
        upcomingByDay.get(dk).push(ev);
      }
    }

    const frag = document.createDocumentFragment();

    // Section 1: Today
    const secToday = document.createElement("div");
    secToday.className = "news-section";
    const headToday = document.createElement("div");
    headToday.className = "news-section-head";
    headToday.textContent = `금일 · ${formatKstDayHeader(todayKey)}`;
    secToday.appendChild(headToday);

    if (todayEvents.length === 0) {
      const empty = document.createElement("div");
      empty.className = "news-empty-inline";
      empty.textContent = "금일 예정된 지표가 없습니다.";
      secToday.appendChild(empty);
    } else {
      for (const ev of todayEvents) {
        secToday.appendChild(buildNewsItemEl(ev, nowSec));
      }
    }
    frag.appendChild(secToday);

    // Section 2: Upcoming
    const secUp = document.createElement("div");
    secUp.className = "news-section";
    const headUp = document.createElement("div");
    headUp.className = "news-section-head";
    headUp.textContent = "예정 뉴스";
    secUp.appendChild(headUp);

    if (upcomingByDay.size === 0) {
      const empty = document.createElement("div");
      empty.className = "news-empty-inline";
      empty.textContent = "이번 주 남은 예정 지표가 없습니다.";
      secUp.appendChild(empty);
    } else {
      for (const [dk, list] of upcomingByDay.entries()) {
        const dayLbl = document.createElement("div");
        dayLbl.className = "news-day-label mono";
        dayLbl.textContent = formatKstDayHeader(dk);
        secUp.appendChild(dayLbl);
        for (const ev of list) {
          secUp.appendChild(buildNewsItemEl(ev, nowSec));
        }
      }
    }
    frag.appendChild(secUp);

    elNewsList.innerHTML = "";
    elNewsList.appendChild(frag);
  }

  async function ensureNewsData(force = false) {
    const now = Date.now();
    if (!force && newsState.events !== null && now - newsState.loadedAt < 300_000) {
      renderNewsList();
      return;
    }
    if (elNewsList && newsState.events === null) {
      elNewsList.innerHTML = '<div class="empty-state">뉴스 일정을 불러오는 중…</div>';
    }
    try {
      const res = await fetch("/api/news", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      newsState.events = Array.isArray(data.events) ? data.events : [];
      newsState.loadedAt = Date.now();
      renderNewsList();
    } catch (err) {
      console.error("Failed to load news:", err);
      if (elNewsList) {
        elNewsList.innerHTML = '<div class="empty-state">뉴스 일정을 불러오지 못했습니다.</div>';
      }
    }
  }

  if (elNewsCcyGroup) {
    elNewsCcyGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-ccy]");
      if (!btn) return;
      newsState.ccy = btn.dataset.ccy;
      renderNewsList();
    });
  }

  // =========================================================================
  // Previous-Day VAH/POC/VAL Touch Pattern Explorer (0 / 1 / 2 / 3 Touches)
  // =========================================================================
  const ZONE_LABELS = {
    above: "VAH 위",
    inside: "VA 안",
    below: "VAL 아래",
  };

  const patState = {
    allDays: null,
    filtered: [],
    k: "all",          // "all" | "0" | "1" | "2" | "3"
    subPat: "all",     // "all" | specific pattern name
    openZone: "all",   // "all" | "above" | "inside" | "below"
    closeZone: "all",  // "all" | "above" | "inside" | "below"
    outSess: "all",    // "all" | "asia" | "london" | "ny_am" | "ny_pm" | "none"
    visibleCount: 150,
    selectedIdx: -1,
  };

  const elPatSubGroup = document.getElementById("pat-sub-group");
  const elPatStatCnt = document.getElementById("stat-pat-cnt");
  const elSearchResults = document.getElementById("search-results");

  async function ensurePatternData() {
    if (patState.allDays !== null) return true;
    setLoading(true);
    try {
      const res = await fetch(`/data/va_patterns.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status} for va_patterns.json`);
      const data = await res.json();
      patState.allDays = data.days || [];
      rebuildSubPatternChips();
      applyPatternFilters();
      return true;
    } catch (err) {
      console.error("Failed to load VA pattern data:", err);
      if (elSearchResults) {
        elSearchResults.innerHTML = '<div class="empty-state">데이터를 불러오지 못했습니다.</div>';
      }
      return false;
    } finally {
      setLoading(false);
    }
  }

  function rebuildSubPatternChips() {
    if (!elPatSubGroup || !patState.allDays) return;
    if (patState.k === "all") {
      elPatSubGroup.classList.add("hidden");
      elPatSubGroup.innerHTML = "";
      return;
    }

    const kNum = Number(patState.k);
    const counts = new Map();
    for (const d of patState.allDays) {
      if (d.k !== kNum) continue;
      counts.set(d.pat, (counts.get(d.pat) || 0) + 1);
    }
    const sortedPats = [...counts.entries()]
      .filter(([, cnt]) => cnt >= 5)
      .sort((a, b) => b[1] - a[1]);

    const frag = document.createDocumentFragment();
    const lbl = document.createElement("span");
    lbl.className = "mfilter-label";
    lbl.textContent = "패턴";
    frag.appendChild(lbl);

    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "mfilter-btn" + (patState.subPat === "all" ? " active" : "");
    allBtn.dataset.pat = "all";
    allBtn.textContent = "전체";
    frag.appendChild(allBtn);

    for (const [patName] of sortedPats) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mfilter-btn" + (patState.subPat === patName ? " active" : "");
      btn.dataset.pat = patName;
      btn.textContent = patName;
      frag.appendChild(btn);
    }

    elPatSubGroup.innerHTML = "";
    elPatSubGroup.appendChild(frag);
    elPatSubGroup.classList.remove("hidden");
  }

  function applyPatternFilters() {
    if (!patState.allDays) return;
    const list = patState.allDays.filter((d) => {
      if (patState.k !== "all" && d.k !== Number(patState.k)) return false;
      if (patState.subPat !== "all" && d.pat !== patState.subPat) return false;
      if (patState.openZone !== "all" && d.openZone !== patState.openZone) return false;
      if (patState.closeZone !== "all" && d.closeZone !== patState.closeZone) return false;
      if (patState.outSess !== "all" && (d.outSess || "none") !== patState.outSess) return false;
      return true;
    });
    patState.filtered = list;
    patState.visibleCount = 150;
    patState.selectedIdx = -1;
    renderPatternList();
  }

  function renderPatternList() {
    const list = patState.filtered;
    if (!elSearchResults) return;

    if (elPatStatCnt) elPatStatCnt.textContent = list.length.toLocaleString();

    if (list.length === 0) {
      elSearchResults.innerHTML = '<div class="empty-state">조건에 맞는 날짜가 없습니다.</div>';
      return;
    }

    const frag = document.createDocumentFragment();
    const limit = Math.min(list.length, patState.visibleCount);

    for (let i = 0; i < limit; i++) {
      const d = list[i];
      const row = document.createElement("div");
      row.className = "pat-row" + (patState.selectedIdx === i ? " selected" : "");
      row.dataset.idx = String(i);

      const ozLabel = ZONE_LABELS[d.openZone] || d.openZone;
      const czLabel = ZONE_LABELS[d.closeZone] || d.closeZone;

      row.innerHTML = `
        <span class="mono">${d.date.slice(2)}</span>
        <span class="pat-name" title="${d.pat}">${d.pat}</span>
        <span class="res-sub">${ozLabel}</span>
        <span class="res-sub">${czLabel}</span>
      `;
      frag.appendChild(row);
    }

    if (limit < list.length) {
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "load-more-btn";
      moreBtn.textContent = `더 보기 (${limit} / ${list.length.toLocaleString()})`;
      moreBtn.addEventListener("click", () => {
        patState.visibleCount += 200;
        renderPatternList();
      });
      frag.appendChild(moreBtn);
    }

    elSearchResults.innerHTML = "";
    elSearchResults.appendChild(frag);
  }

  // Jump chart to previous day + selected pattern day, framed right of the side drawer
  async function selectPatternDay(idx) {
    if (idx < 0 || idx >= patState.filtered.length || !state.manifest) return;
    if (state.timeframe !== "1m") {
      await switchTimeframe("1m", false);
    }
    const rec = patState.filtered[idx];
    patState.selectedIdx = idx;

    if (elSearchResults) {
      let selectedEl = null;
      elSearchResults.querySelectorAll(".pat-row").forEach((r) => {
        const isMatch = Number(r.dataset.idx) === idx;
        r.classList.toggle("selected", isMatch);
        if (isMatch) selectedEl = r;
      });
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: "nearest" });
      }
    }

    const totalChunks = state.manifest.chunks.length;
    const c0 = Math.max(0, Math.min(rec.prevChunk, rec.chunk));
    const c1 = Math.min(totalChunks - 1, Math.max(rec.prevChunk, rec.chunk));

    const alreadyLoaded = c0 >= state.loadedStartChunk && c1 <= state.loadedEndChunk;
    if (!alreadyLoaded) {
      setLoading(true);
      try {
        let allCandles = [];
        let allEmas = [];
        for (let ci = c0; ci <= c1; ci++) {
          const { candles, emas } = await fetchChunk(ci);
          allCandles = allCandles.concat(candles);
          allEmas = allEmas.concat(emas);
        }
        state.loadedStartChunk = c0;
        state.loadedEndChunk = c1;
        state.adjCandles = allCandles;
        state.adjEmas = allEmas;
        renderAllSeries();
      } finally {
        setLoading(false);
      }
    }

    patternHighlight.setDay(rec);

    const candles = state.candles;
    let pStart = -1;
    let cEnd = -1;
    for (let i = 0; i < candles.length; i++) {
      const dk = getTradingDayKey(candles[i].time);
      if (dk === rec.prevDate && pStart < 0) pStart = i;
      if (dk === rec.date) cEnd = i;
    }
    if (pStart < 0 || cEnd < 0) return;

    const len = cEnd - pStart + 1;
    const priceAxisW = 68;
    const plotW = Math.max(300, elChart.clientWidth - priceAxisW);
    const drawerOpen = sideDrawer && sideDrawer.classList.contains("open");
    const drawerW = drawerOpen ? sideDrawer.offsetWidth : 0;
    const visibleW = Math.max(160, plotW - drawerW);

    const targetPx = visibleW * 0.86;
    const barPx = targetPx / len;
    const sideMarginPx = visibleW * 0.07;
    const padLeft = (drawerW + sideMarginPx) / barPx;
    const padRight = sideMarginPx / barPx;

    chart.priceScale("right").applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.20, bottom: 0.20 },
    });
    chart.timeScale().setVisibleLogicalRange({
      from: pStart - padLeft,
      to: cEnd + padRight,
    });
  }

  // Bind touch count (All / 0 / 1 / 2 / 3), sub-pattern, close zone, and row click
  const elPatKGroup = document.getElementById("pat-k-group");
  if (elPatKGroup) {
    elPatKGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-k]");
      if (!btn) return;
      patState.k = btn.dataset.k;
      patState.subPat = "all";
      rebuildSubPatternChips();
      applyPatternFilters();
    });
  }

  if (elPatSubGroup) {
    elPatSubGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-pat]");
      if (!btn) return;
      elPatSubGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      patState.subPat = btn.dataset.pat;
      applyPatternFilters();
    });
  }

  const elPatOpenGroup = document.getElementById("pat-open-group");
  if (elPatOpenGroup) {
    elPatOpenGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-oz]");
      if (!btn) return;
      elPatOpenGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      patState.openZone = btn.dataset.oz;
      applyPatternFilters();
    });
  }

  const elPatCloseGroup = document.getElementById("pat-close-group");
  if (elPatCloseGroup) {
    elPatCloseGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-cz]");
      if (!btn) return;
      elPatCloseGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      patState.closeZone = btn.dataset.cz;
      applyPatternFilters();
    });
  }

  const elPatOutGroup = document.getElementById("pat-out-group");
  if (elPatOutGroup) {
    elPatOutGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-os]");
      if (!btn) return;
      elPatOutGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      patState.outSess = btn.dataset.os;
      applyPatternFilters();
    });
  }

  if (elSearchResults) {
    elSearchResults.addEventListener("click", (e) => {
      const row = e.target.closest(".pat-row");
      if (!row) return;
      selectPatternDay(Number(row.dataset.idx));
    });
  }

  // Full chart reset: clear Search, CISD & Trade overlay markers + return to latest session
  async function resetChartView() {
    patternHighlight.setDay(null);
    cisdOverlay.setEvent(null);
    tradeOverlay.setTrade(null);
    stopTradePicking();
    patState.selectedIdx = -1;
    tradeState.selectedIdx = -1;
    if (elSearchResults) {
      elSearchResults.querySelectorAll(".pat-row").forEach((r) => r.classList.remove("selected"));
    }
    if (elTradesList) {
      elTradesList.querySelectorAll(".trade-row").forEach((r) => r.classList.remove("selected"));
    }

    if (
      state.manifest &&
      state.loadedEndChunk < state.manifest.chunks.length - 1
    ) {
      await loadInitial();
    } else {
      focusLastCompletedSession();
    }
  }

  // Right-click context menu on chart
  const elCtxMenu = document.getElementById("chart-context-menu");
  const elCtxReset = document.getElementById("ctx-reset-chart");

  function hideContextMenu() {
    if (elCtxMenu) elCtxMenu.classList.add("hidden");
  }

  if (elChart && elCtxMenu) {
    elChart.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      elCtxMenu.classList.remove("hidden");
      const menuW = elCtxMenu.offsetWidth || 170;
      const menuH = elCtxMenu.offsetHeight || 38;
      const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
      const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
      elCtxMenu.style.left = `${Math.max(8, x)}px`;
      elCtxMenu.style.top = `${Math.max(8, y)}px`;
    });

    window.addEventListener("mousedown", (e) => {
      if (!elCtxMenu.contains(e.target)) hideContextMenu();
    });
    window.addEventListener("wheel", hideContextMenu, { passive: true });
    window.addEventListener("resize", hideContextMenu);
  }

  if (elCtxReset) {
    elCtxReset.addEventListener("click", () => {
      hideContextMenu();
      resetChartView();
    });
  }

  // Go-to-Date Modal (Bottom bar button + Chart right-click menu)
  const elBtnGotoDate = document.getElementById("btn-goto-date");
  const elCtxGotoDate = document.getElementById("ctx-goto-date");
  const elGotoModal = document.getElementById("goto-modal");
  const elGotoClose = document.getElementById("goto-close");
  const elGotoForm = document.getElementById("goto-form");
  const elGotoInput = document.getElementById("goto-date-input");
  const elGotoStatus = document.getElementById("goto-status");

  function openGotoModal() {
    if (!elGotoModal) return;
    if (elGotoStatus) elGotoStatus.textContent = "";
    if (elGotoInput && state.manifest) {
      const minP = formatDateParts(state.manifest.start_time, "UTC");
      const maxP = formatDateParts(state.manifest.end_time, "UTC");
      elGotoInput.min = `${minP.year}-${minP.month}-${minP.day}`;
      elGotoInput.max = `${maxP.year}-${maxP.month}-${maxP.day}`;
      if (!elGotoInput.value) elGotoInput.value = elGotoInput.max;
    }
    elGotoModal.classList.remove("hidden");
    if (elGotoInput) elGotoInput.focus();
  }

  function closeGotoModal() {
    if (!elGotoModal) return;
    elGotoModal.classList.add("hidden");
  }

  async function jumpToAnyDate(dateStr) {
    if (!dateStr || !state.manifest) return false;
    // Target NY RTH open (~14:30 UTC) of the chosen date for intraday, or 00:00 UTC for daily+
    const targetSec = DATE_ONLY_TFS.has(state.timeframe)
      ? Math.floor(new Date(`${dateStr}T00:00:00Z`).getTime() / 1000)
      : Math.floor(new Date(`${dateStr}T14:30:00Z`).getTime() / 1000);
    if (!Number.isFinite(targetSec)) return false;

    if (INTRADAY_TFS.has(state.timeframe)) {
      const chunks = state.manifest.chunks;
      let targetChunk = chunks.length - 1;
      for (let i = 0; i < chunks.length; i++) {
        if (targetSec <= chunks[i].end) {
          targetChunk = i;
          break;
        }
      }
      const c0 = Math.max(0, targetChunk - (state.timeframe === "15m" ? 1 : 0));
      const c1 = Math.min(chunks.length - 1, targetChunk + 1);
      const alreadyLoaded = c0 >= state.loadedStartChunk && c1 <= state.loadedEndChunk;
      if (!alreadyLoaded) {
        setLoading(true);
        try {
          let allCandles = [];
          let allEmas = [];
          for (let ci = c0; ci <= c1; ci++) {
            const { candles, emas } = await fetchChunk(ci);
            allCandles = allCandles.concat(candles);
            allEmas = allEmas.concat(emas);
          }
          state.loadedStartChunk = c0;
          state.loadedEndChunk = c1;
          state.adjCandles = allCandles;
          state.adjEmas = allEmas;
          renderAllSeries();
        } finally {
          setLoading(false);
        }
      }
    }

    const candles = state.candles;
    if (!candles || candles.length === 0) return false;

    // Find first bar >= targetSec (snaps weekends/holidays to next trading session)
    let hitIdx = candles.length - 1;
    for (let i = 0; i < candles.length; i++) {
      if (candles[i].time >= targetSec) {
        hitIdx = i;
        break;
      }
    }

    const spanMap = { "1m": 320, "5m": 200, "15m": 160, "1h": 150, "4h": 140, "1d": 130, "1w": 120, "1M": 60 };
    const span = Math.min(candles.length, spanMap[state.timeframe] || 160);
    const half = span * 0.5;
    chart.priceScale("right").applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.14, bottom: 0.14 },
    });
    chart.timeScale().setVisibleLogicalRange({
      from: hitIdx - half,
      to: hitIdx + half,
    });
    return true;
  }

  if (elBtnGotoDate) elBtnGotoDate.addEventListener("click", openGotoModal);
  if (elCtxGotoDate) {
    elCtxGotoDate.addEventListener("click", () => {
      hideContextMenu();
      openGotoModal();
    });
  }
  if (elGotoClose) elGotoClose.addEventListener("click", closeGotoModal);
  if (elGotoForm) {
    elGotoForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const val = elGotoInput ? elGotoInput.value : "";
      if (!val) {
        if (elGotoStatus) elGotoStatus.textContent = "날짜를 선택해주세요.";
        return;
      }
      const ok = await jumpToAnyDate(val);
      if (ok) closeGotoModal();
      else if (elGotoStatus) elGotoStatus.textContent = "해당 날짜의 데이터를 찾을 수 없습니다.";
    });
  }

  // =========================================================================
  // Trades Journal (2-Click Chart Capture, Auto-Context, Stats & Review)
  // =========================================================================
  const TRADES_STORAGE_KEY = "prkmn-trades-v1";
  const TRADE_SESS_LABELS = {
    asia: "Asia",
    london: "London",
    ny_am: "NY AM",
    ny_pm: "NY PM",
    other: "Other",
  };

  const tradeState = {
    items: [],
    filtered: [],
    filterRes: "all",   // "all" | "win" | "loss"
    filterSess: "all",  // "all" | "asia" | "london" | "ny_am" | "ny_pm"
    selectedIdx: -1,
    pickStep: 0,        // 0 = idle, 1 = waiting entry click, 2 = waiting exit click
    draft: null,
    editingId: null,    // non-null when editing an existing trade
    expandedMemoIds: new Set(),
  };

  const elChartStage = document.querySelector(".chart-stage");
  const elBtnNewTrade = document.getElementById("btn-new-trade");
  const elBtnCancelTrade = document.getElementById("btn-cancel-trade");
  const elBtnSaveTrade = document.getElementById("btn-save-trade");
  const elBtnRepick = document.getElementById("btn-repick-trade");
  const elTradeForm = document.getElementById("trade-form");
  const elPickHint = document.getElementById("trade-pick-hint");
  const elTfSideGroup = document.getElementById("tf-side-group");
  const elTfAutoMeta = document.getElementById("tf-auto-meta");
  const elTfTagsGroup = document.getElementById("tf-tags-group");
  const elTfMemo = document.getElementById("tf-memo");
  const elTradesList = document.getElementById("trades-list");
  const elTrStatCnt = document.getElementById("tr-stat-cnt");
  const elTrStatWin = document.getElementById("tr-stat-win");
  const elTrStatRr = document.getElementById("tr-stat-rr");
  const elTrStatMfe = document.getElementById("tr-stat-mfe");
  const elTrStatLs = document.getElementById("tr-stat-ls");
  const elTrStatDur = document.getElementById("tr-stat-dur");
  const elTrStatStreak = document.getElementById("tr-stat-streak");
  const elTrStatPf = document.getElementById("tr-stat-pf");

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function loadTradesFromStorage() {
    try {
      const raw = localStorage.getItem(TRADES_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      tradeState.items = Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      tradeState.items = [];
    }
  }

  function saveTradesToStorage() {
    try {
      localStorage.setItem(TRADES_STORAGE_KEY, JSON.stringify(tradeState.items));
    } catch (_) {}
  }

  function findChunkForTs(ts) {
    if (!state.manifest || !state.manifest.chunks) return 0;
    const chunks = state.manifest.chunks;
    for (let i = 0; i < chunks.length; i++) {
      if (ts >= chunks[i].start && ts <= chunks[i].end) return i;
    }
    return chunks.length - 1;
  }

  // Assign timestamp to nearest session within the SAME CME trading day (18:00 ET = 0 .. 17:00 ET = 1380)
  // Linear distance prevents 18:00-18:14 ET (new day open) from wrapping into previous day's NY PM
  const CME_SESSION_RANGES = [
    { id: "asia", startG: 120, endG: 360 },     // 20:00 - 00:00 ET
    { id: "london", startG: 480, endG: 660 },   // 02:00 - 05:00 ET
    { id: "ny_am", startG: 930, endG: 1020 },   // 09:30 - 11:00 ET
    { id: "ny_pm", startG: 1140, endG: 1350 },  // 13:00 - 16:30 ET
  ];

  function classifyTradeSession(unixSec) {
    const m = getEtMinutes(unixSec);
    const g = (m - 18 * 60 + 1440) % 1440;
    let bestId = CME_SESSION_RANGES[0].id;
    let bestDist = Infinity;
    for (const s of CME_SESSION_RANGES) {
      if (g >= s.startG && g < s.endG) return s.id;
      const d = g < s.startG ? s.startG - g : g - s.endG;
      if (d < bestDist) {
        bestDist = d;
        bestId = s.id;
      }
    }
    return bestId;
  }

  function getAdjOffsetAt(unixSec) {
    if (state.useAdj || !state.manifest || !state.manifest.adj_segments) return 0;
    const segs = state.manifest.adj_segments;
    let off = segs[0].offset;
    for (let k = 1; k < segs.length; k++) {
      if (segs[k].start <= unixSec) off = segs[k].offset;
      else break;
    }
    return off;
  }

  // Clamp a screen Y coordinate to a candle's [low, high] and return B-ADJ price rounded to 0.25 tick
  function clampPriceToCandle(barIdx, cssY) {
    const dispBar = state.candles[barIdx];
    const adjBar = state.adjCandles[barIdx];
    if (!dispBar || !adjBar) return null;
    const rawPx = candleSeries.coordinateToPrice(cssY);
    if (rawPx === null || Number.isNaN(rawPx)) return adjBar.close;
    const clampedDisp = Math.max(dispBar.low, Math.min(dispBar.high, rawPx));
    const adjOff = getAdjOffsetAt(adjBar.time);
    const adjPx = clampedDisp + adjOff;
    return Math.round(adjPx * 4) / 4;
  }

  function syncSideButtons(side) {
    if (!elTfSideGroup) return;
    elTfSideGroup.querySelectorAll("button[data-side]").forEach((b) => {
      b.classList.toggle("active", b.dataset.side === side);
    });
  }

  function setPickStep(step) {
    tradeState.pickStep = step;
    if (elChartStage) elChartStage.classList.toggle("picking-mode", step > 0);
    if (!elPickHint) return;
    elPickHint.classList.toggle("active", step > 0);
    if (step === 1) elPickHint.textContent = "1/2 · 차트 캔들 안의 진입 위치를 클릭하세요";
    else if (step === 2) elPickHint.textContent = "2/2 · 차트 캔들 안의 청산 위치를 클릭하세요";
    else elPickHint.textContent = "선택 완료 · 마커를 드래그해 위치 조정 가능";
  }

  function stopTradePicking() {
    setPickStep(0);
  }

  function recomputeDraftMetrics() {
    const d = tradeState.draft;
    if (!d) return;

    const dir = d.side === "short" ? -1 : 1;
    if (d.entry_price != null && d.exit_price != null) {
      d.pnl_pt = Math.round((d.exit_price - d.entry_price) * dir * 100) / 100;
    }

    if (d.entry_ts && d.exit_ts && d.entry_price != null) {
      let maxH = -Infinity;
      let minL = Infinity;
      for (let i = 0; i < state.adjCandles.length; i++) {
        const c = state.adjCandles[i];
        if (c.time < d.entry_ts) continue;
        if (c.time > d.exit_ts) break;
        if (c.high > maxH) maxH = c.high;
        if (c.low < minL) minL = c.low;
      }
      if (Number.isFinite(maxH) && Number.isFinite(minL)) {
        if (d.side === "long") {
          d.mfe_pt = Math.round((maxH - d.entry_price) * 100) / 100;
          d.mae_pt = Math.round((minL - d.entry_price) * 100) / 100;
        } else {
          d.mfe_pt = Math.round((d.entry_price - minL) * 100) / 100;
          d.mae_pt = Math.round((d.entry_price - maxH) * 100) / 100;
        }
      }
      d.duration_min = Math.max(1, Math.round((d.exit_ts - d.entry_ts) / 60));
    }

    if (elTfAutoMeta) {
      const sessStr = d.session ? (TRADE_SESS_LABELS[d.session] || d.session) : "—";
      const emaStr = d.ema_pos ? (d.ema_pos === "above" ? "위" : "아래") : "—";
      const durStr = d.duration_min ? `${d.duration_min}분` : "—";
      const mfeStr =
        d.mfe_pt != null && d.mae_pt != null
          ? `+${d.mfe_pt.toFixed(1)} / ${d.mae_pt.toFixed(1)}`
          : "—";
      elTfAutoMeta.innerHTML = `
        <span>세션: ${sessStr}</span>
        <span>1h EMA: ${emaStr}</span>
        <span>보유: ${durStr}</span>
        <span>MFE/MAE: ${mfeStr}</span>
      `;
    }

    if (d.entry_ts && d.entry_price != null) {
      tradeOverlay.setTrade({ ...d });
    }
  }

  function resetDraftForm() {
    tradeState.draft = {
      side: "long",
      entry_ts: null,
      entry_price: null,
      exit_ts: null,
      exit_price: null,
      qty: 1,
      pnl_pt: null,
      mfe_pt: null,
      mae_pt: null,
      duration_min: null,
      session: null,
      ema_pos: null,
      tags: [],
      memo: "",
    };
    syncSideButtons("long");
    if (elTfMemo) elTfMemo.value = "";
    if (elTfTagsGroup) {
      elTfTagsGroup.querySelectorAll(".tag-chip").forEach((b) => b.classList.remove("active"));
    }
    tradeOverlay.setTrade(null);
    recomputeDraftMetrics();
  }

  // Subscribe to chart click for 2-click entry/exit capture at exact clicked Y within candle [low, high]
  chart.subscribeClick((param) => {
    if (tradeState.pickStep === 0 || !param || param.time === undefined || !param.point) return;
    const clickedTs = param.time;
    const barIdx = state.adjCandles.findIndex((c) => c.time === clickedTs);
    if (barIdx < 0) return;

    const bar = state.adjCandles[barIdx];
    const emaPt = state.adjEmas[barIdx];
    const pickedPrice = clampPriceToCandle(barIdx, param.point.y);
    if (pickedPrice === null) return;
    const d = tradeState.draft;
    if (!d) return;

    if (tradeState.pickStep === 1) {
      d.entry_ts = bar.time;
      d.entry_price = pickedPrice;
      d.session = classifyTradeSession(bar.time);
      d.ema_pos = emaPt && pickedPrice >= emaPt.value ? "above" : "below";
      d.chunk_entry = findChunkForTs(bar.time);
      setPickStep(2);
      recomputeDraftMetrics();
    } else if (tradeState.pickStep === 2) {
      if (bar.time < d.entry_ts) {
        d.exit_ts = d.entry_ts;
        d.exit_price = d.entry_price;
        d.chunk_exit = d.chunk_entry;
        d.entry_ts = bar.time;
        d.entry_price = pickedPrice;
        d.session = classifyTradeSession(bar.time);
        d.ema_pos = emaPt && pickedPrice >= emaPt.value ? "above" : "below";
        d.chunk_entry = findChunkForTs(bar.time);
      } else {
        d.exit_ts = bar.time;
        d.exit_price = pickedPrice;
        d.chunk_exit = findChunkForTs(bar.time);
      }
      const inferredSide = d.exit_price >= d.entry_price ? "long" : "short";
      d.side = inferredSide;
      syncSideButtons(inferredSide);
      setPickStep(0);
      recomputeDraftMetrics();
    }
  });

  // Drag-and-move Entry ("L"/"S") and Exit ("X") markers directly on chart
  let dragHandle = null; // null | "entry" | "exit"

  function getHandleScreenCoords(tr) {
    if (!tr || state.candles.length < 2) return null;
    const timeScale = chart.timeScale();
    const logicalRange = timeScale.getVisibleLogicalRange();
    if (!logicalRange) return null;
    const idxToCssX = buildIndexToCssX(timeScale, logicalRange, state.candles);
    if (!idxToCssX) return null;

    let entryIdx = -1;
    let exitIdx = -1;
    for (let i = 0; i < state.candles.length; i++) {
      const t = state.candles[i].time;
      if (t === tr.entry_ts) entryIdx = i;
      if (tr.exit_ts && t === tr.exit_ts) exitIdx = i;
    }
    const adjOff = getAdjOffsetAt(tr.entry_ts);
    const entryPt =
      entryIdx >= 0 && tr.entry_price != null
        ? { x: idxToCssX(entryIdx), y: candleSeries.priceToCoordinate(tr.entry_price - adjOff) }
        : null;
    const exitPt =
      exitIdx >= 0 && tr.exit_price != null
        ? { x: idxToCssX(exitIdx), y: candleSeries.priceToCoordinate(tr.exit_price - adjOff) }
        : null;
    return { entryPt, exitPt };
  }

  function hitTestTradeHandle(cssX, cssY) {
    if (!elTradeForm || elTradeForm.classList.contains("hidden") || !tradeState.draft) return null;
    const pts = getHandleScreenCoords(tradeState.draft);
    if (!pts) return null;
    const hitR = 14;
    if (pts.exitPt && pts.exitPt.y !== null) {
      if (Math.hypot(cssX - pts.exitPt.x, cssY - pts.exitPt.y) <= hitR) return "exit";
    }
    if (pts.entryPt && pts.entryPt.y !== null) {
      if (Math.hypot(cssX - pts.entryPt.x, cssY - pts.entryPt.y) <= hitR) return "entry";
    }
    return null;
  }

  if (elChart) {
    elChart.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || tradeState.pickStep > 0) return;
      const rect = elChart.getBoundingClientRect();
      const hit = hitTestTradeHandle(e.clientX - rect.left, e.clientY - rect.top);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      dragHandle = hit;
      chart.applyOptions({ handleScroll: { pressedMouseMove: false } });
      if (elChartStage) {
        elChartStage.classList.remove("hovering-handle");
        elChartStage.classList.add("dragging-handle");
      }
    });

    elChart.addEventListener("mousemove", (e) => {
      const rect = elChart.getBoundingClientRect();
      const cssX = e.clientX - rect.left;
      const cssY = e.clientY - rect.top;

      if (!dragHandle) {
        if (tradeState.pickStep === 0 && elChartStage) {
          const hit = hitTestTradeHandle(cssX, cssY);
          elChartStage.classList.toggle("hovering-handle", hit !== null);
        }
        return;
      }

      const d = tradeState.draft;
      if (!d || state.candles.length === 0) return;
      const logical = chart.timeScale().coordinateToLogical(cssX);
      if (logical === null) return;
      const barIdx = Math.max(0, Math.min(state.candles.length - 1, Math.round(logical)));
      const bar = state.adjCandles[barIdx];
      const emaPt = state.adjEmas[barIdx];
      const clampedPx = clampPriceToCandle(barIdx, cssY);
      if (clampedPx === null) return;

      if (dragHandle === "entry") {
        d.entry_ts = bar.time;
        d.entry_price = clampedPx;
        d.session = classifyTradeSession(bar.time);
        d.ema_pos = emaPt && clampedPx >= emaPt.value ? "above" : "below";
        d.chunk_entry = findChunkForTs(bar.time);
      } else if (dragHandle === "exit") {
        d.exit_ts = bar.time;
        d.exit_price = clampedPx;
        d.chunk_exit = findChunkForTs(bar.time);
      }

      // Keep entry_ts <= exit_ts if user dragged one past the other
      if (d.entry_ts && d.exit_ts && d.entry_ts > d.exit_ts) {
        [d.entry_ts, d.exit_ts] = [d.exit_ts, d.entry_ts];
        [d.entry_price, d.exit_price] = [d.exit_price, d.entry_price];
        [d.chunk_entry, d.chunk_exit] = [d.chunk_exit, d.chunk_entry];
        dragHandle = dragHandle === "entry" ? "exit" : "entry";
        d.session = classifyTradeSession(d.entry_ts);
      }

      recomputeDraftMetrics();
    });

    window.addEventListener("mouseup", () => {
      if (!dragHandle) return;
      dragHandle = null;
      chart.applyOptions({ handleScroll: { pressedMouseMove: true } });
      if (elChartStage) elChartStage.classList.remove("dragging-handle");
    });
  }

  function formatAvgDuration(mins) {
    if (!Number.isFinite(mins) || mins <= 0) return "—";
    const r = Math.round(mins);
    if (r < 60) return `${r}분`;
    const h = Math.floor(r / 60);
    const m = r % 60;
    return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
  }

  function renderTradesList() {
    if (!elTradesList) return;
    const list = tradeState.items.filter((tr) => {
      if (tradeState.filterRes === "win" && !(tr.pnl_pt > 0)) return false;
      if (tradeState.filterRes === "loss" && !(tr.pnl_pt < 0)) return false;
      if (tradeState.filterSess !== "all" && tr.session !== tradeState.filterSess) return false;
      return true;
    });
    tradeState.filtered = list;

    if (list.length === 0) {
      if (elTrStatCnt) elTrStatCnt.textContent = "0";
      if (elTrStatWin) elTrStatWin.textContent = "—";
      if (elTrStatRr) elTrStatRr.textContent = "—";
      if (elTrStatMfe) elTrStatMfe.textContent = "—";
      if (elTrStatLs) elTrStatLs.textContent = "—";
      if (elTrStatDur) elTrStatDur.textContent = "—";
      if (elTrStatStreak) elTrStatStreak.textContent = "—";
      if (elTrStatPf) elTrStatPf.textContent = "—";
      elTradesList.innerHTML = '<div class="empty-state">기록된 매매가 없습니다.</div>';
      return;
    }

    const winList = list.filter((t) => t.pnl_pt > 0);
    const lossList = list.filter((t) => t.pnl_pt < 0);
    const wins = winList.length;
    const losses = lossList.length;
    const winPct = ((wins / list.length) * 100).toFixed(1);

    const avgWinPt = wins > 0 ? winList.reduce((s, t) => s + t.pnl_pt, 0) / wins : null;
    const avgLossPt = losses > 0 ? lossList.reduce((s, t) => s + Math.abs(t.pnl_pt), 0) / losses : null;
    let rrStr = "—";
    if (avgWinPt != null && avgLossPt != null && avgLossPt > 0) {
      rrStr = (avgWinPt / avgLossPt).toFixed(2);
    } else if (avgWinPt != null && losses === 0) {
      rrStr = "∞";
    }

    const withEx = list.filter((t) => t.mfe_pt != null && t.mae_pt != null);
    const avgMfe = withEx.length ? withEx.reduce((s, t) => s + t.mfe_pt, 0) / withEx.length : null;
    const avgMae = withEx.length ? withEx.reduce((s, t) => s + t.mae_pt, 0) / withEx.length : null;

    const longs = list.filter((t) => t.side !== "short");
    const shorts = list.filter((t) => t.side === "short");
    const longWinStr = longs.length ? `${Math.round((longs.filter((t) => t.pnl_pt > 0).length / longs.length) * 100)}%` : "—";
    const shortWinStr = shorts.length ? `${Math.round((shorts.filter((t) => t.pnl_pt > 0).length / shorts.length) * 100)}%` : "—";

    const withDur = list.filter((t) => Number.isFinite(t.duration_min) && t.duration_min > 0);
    const avgDur = withDur.length ? withDur.reduce((s, t) => s + t.duration_min, 0) / withDur.length : null;

    const chrono = [...list].sort((a, b) => (a.entry_ts || 0) - (b.entry_ts || 0));
    let maxW = 0, maxL = 0, curW = 0, curL = 0;
    for (const t of chrono) {
      if (t.pnl_pt > 0) {
        curW++; curL = 0;
        if (curW > maxW) maxW = curW;
      } else if (t.pnl_pt < 0) {
        curL++; curW = 0;
        if (curL > maxL) maxL = curL;
      } else {
        curW = 0; curL = 0;
      }
    }

    const grossWin = winList.reduce((s, t) => s + t.pnl_pt, 0);
    const grossLoss = lossList.reduce((s, t) => s + Math.abs(t.pnl_pt), 0);
    let pfStr = "—";
    if (grossLoss > 0) pfStr = (grossWin / grossLoss).toFixed(2);
    else if (grossWin > 0) pfStr = "∞";

    if (elTrStatCnt) elTrStatCnt.textContent = `${list.length} (${wins}승 ${losses}패)`;
    if (elTrStatWin) elTrStatWin.textContent = `${winPct}%`;
    if (elTrStatRr) elTrStatRr.textContent = rrStr;
    if (elTrStatMfe) {
      elTrStatMfe.textContent =
        avgMfe != null && avgMae != null ? `+${avgMfe.toFixed(0)} / ${avgMae.toFixed(0)}` : "—";
    }
    if (elTrStatLs) elTrStatLs.textContent = `${longWinStr} / ${shortWinStr}`;
    if (elTrStatDur) elTrStatDur.textContent = formatAvgDuration(avgDur);
    if (elTrStatStreak) elTrStatStreak.textContent = `${maxW}승 / ${maxL}패`;
    if (elTrStatPf) elTrStatPf.textContent = pfStr;

    const frag = document.createDocumentFragment();
    for (let i = 0; i < list.length; i++) {
      const tr = list[i];
      const item = document.createElement("div");
      item.className = "trade-item";

      const row = document.createElement("div");
      row.className = "trade-row" + (tradeState.selectedIdx === i ? " selected" : "");
      row.dataset.idx = String(i);

      const p = formatDateParts(tr.entry_ts);
      const dtStr = `${p.year.slice(2)}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
      const sideLabel = tr.side === "short" ? "Short" : "Long";
      const sideCls = tr.side === "short" ? "res-neg" : "res-pos";
      const sessLabel = TRADE_SESS_LABELS[tr.session] || "—";
      const durStr = tr.duration_min ? `${tr.duration_min}m` : "—";
      const tagsStr = Array.isArray(tr.tags) && tr.tags.length > 0 ? tr.tags.join(" · ") : "";
      const hasMemo = Boolean(tr.memo && tr.memo.trim());
      const isExpanded = hasMemo && tradeState.expandedMemoIds.has(tr.id);

      const memoCellHtml = hasMemo
        ? `<button class="trade-memo-trigger${isExpanded ? " open" : ""}" type="button" data-memo-toggle="${escapeHtml(tr.id)}" title="메모 펼치기/접기">
             <span class="trade-memo-text">${escapeHtml(tr.memo)}</span>
             <span class="trade-memo-caret">▾</span>
           </button>`
        : `<span class="trade-memo-empty">—</span>`;

      row.innerHTML = `
        <span class="mono">${dtStr}</span>
        <span class="${sideCls}">${sideLabel}</span>
        <span class="res-sub">${sessLabel}</span>
        <span class="mono res-sub">${durStr}</span>
        <span class="trade-tag-cell" title="${escapeHtml(tagsStr)}">${escapeHtml(tagsStr) || "—"}</span>
        ${memoCellHtml}
        <span class="trade-row-actions">
          <button class="trade-edit-btn" type="button" data-edit="${i}" title="수정">&#9998;</button>
          <button class="trade-del-btn" type="button" data-del="${escapeHtml(tr.id)}" title="삭제">&times;</button>
        </span>
      `;
      item.appendChild(row);

      if (hasMemo) {
        const drawer = document.createElement("div");
        drawer.className = "trade-memo-drawer" + (isExpanded ? "" : " hidden");
        drawer.dataset.memoDrawer = tr.id;
        const metaBits = [];
        if (tagsStr) metaBits.push(`태그: ${escapeHtml(tagsStr)}`);
        if (tr.mfe_pt != null && tr.mae_pt != null) {
          metaBits.push(`MFE/MAE: +${tr.mfe_pt.toFixed(1)} / ${tr.mae_pt.toFixed(1)}`);
        }
        if (tr.ema_pos) metaBits.push(`1h EMA: ${tr.ema_pos === "above" ? "위" : "아래"}`);
        const metaHtml = metaBits.length
          ? `<div class="trade-memo-drawer-meta mono">${metaBits.map((b) => `<span>${b}</span>`).join("")}</div>`
          : "";
        drawer.innerHTML = `${metaHtml}<div>${escapeHtml(tr.memo)}</div>`;
        item.appendChild(drawer);
      }

      frag.appendChild(item);
    }

    elTradesList.innerHTML = "";
    elTradesList.appendChild(frag);
  }

  async function selectTradeForReview(idx) {
    if (idx < 0 || idx >= tradeState.filtered.length || !state.manifest) return;
    if (state.timeframe !== "1m") {
      await switchTimeframe("1m", false);
    }
    const tr = tradeState.filtered[idx];
    tradeState.selectedIdx = idx;

    if (elTradesList) {
      let selectedEl = null;
      elTradesList.querySelectorAll(".trade-row").forEach((r) => {
        const isMatch = Number(r.dataset.idx) === idx;
        r.classList.toggle("selected", isMatch);
        if (isMatch) selectedEl = r;
      });
      if (selectedEl) selectedEl.scrollIntoView({ block: "nearest" });
    }

    const totalChunks = state.manifest.chunks.length;
    const c0 = Math.max(0, Math.min(tr.chunk_entry ?? totalChunks - 1, tr.chunk_exit ?? totalChunks - 1));
    const c1 = Math.min(totalChunks - 1, Math.max(tr.chunk_entry ?? totalChunks - 1, tr.chunk_exit ?? totalChunks - 1));

    const alreadyLoaded = c0 >= state.loadedStartChunk && c1 <= state.loadedEndChunk;
    if (!alreadyLoaded) {
      setLoading(true);
      try {
        let allCandles = [];
        let allEmas = [];
        for (let ci = c0; ci <= c1; ci++) {
          const { candles, emas } = await fetchChunk(ci);
          allCandles = allCandles.concat(candles);
          allEmas = allEmas.concat(emas);
        }
        state.loadedStartChunk = c0;
        state.loadedEndChunk = c1;
        state.adjCandles = allCandles;
        state.adjEmas = allEmas;
        renderAllSeries();
      } finally {
        setLoading(false);
      }
    }

    tradeOverlay.setTrade(tr);

    // Frame around entry..exit with comfortable context right of the 720px Trades drawer
    let eIdx = -1;
    let xIdx = -1;
    for (let i = 0; i < state.candles.length; i++) {
      const t = state.candles[i].time;
      if (eIdx < 0 && t >= tr.entry_ts) eIdx = i;
      if (t <= tr.exit_ts) xIdx = i;
    }
    if (eIdx < 0) return;
    if (xIdx < eIdx) xIdx = eIdx;

    const span = Math.max(60, (xIdx - eIdx + 1) * 2.4);
    const center = (eIdx + xIdx) * 0.5;
    const fromBar = center - span * 0.5;
    const toBar = center + span * 0.5;

    const priceAxisW = 68;
    const plotW = Math.max(300, elChart.clientWidth - priceAxisW);
    const drawerOpen = sideDrawer && sideDrawer.classList.contains("open");
    const drawerW = drawerOpen ? sideDrawer.offsetWidth : 0;
    const visibleW = Math.max(160, plotW - drawerW);
    const targetPx = visibleW * 0.80;
    const barPx = targetPx / span;
    const padLeft = (drawerW + visibleW * 0.10) / barPx;
    const padRight = (visibleW * 0.10) / barPx;

    chart.priceScale("right").applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.20, bottom: 0.20 },
    });
    chart.timeScale().setVisibleLogicalRange({
      from: fromBar - padLeft,
      to: toBar + padRight,
    });
  }

  async function startEditTrade(idx) {
    if (idx < 0 || idx >= tradeState.filtered.length || !elTradeForm) return;
    const tr = tradeState.filtered[idx];
    await selectTradeForReview(idx);

    tradeState.editingId = tr.id;
    tradeState.draft = {
      side: tr.side || "long",
      entry_ts: tr.entry_ts,
      entry_price: tr.entry_price,
      exit_ts: tr.exit_ts || tr.entry_ts,
      exit_price: tr.exit_price,
      qty: tr.qty || 1,
      pnl_pt: tr.pnl_pt ?? 0,
      mfe_pt: tr.mfe_pt ?? null,
      mae_pt: tr.mae_pt ?? null,
      duration_min: tr.duration_min || 1,
      session: tr.session || "other",
      ema_pos: tr.ema_pos || null,
      tags: Array.isArray(tr.tags) ? [...tr.tags] : [],
      memo: tr.memo || "",
      chunk_entry: tr.chunk_entry,
      chunk_exit: tr.chunk_exit,
      created_at: tr.created_at,
    };

    syncSideButtons(tradeState.draft.side);
    if (elTfMemo) elTfMemo.value = tradeState.draft.memo;
    if (elTfTagsGroup) {
      const tagSet = new Set(tradeState.draft.tags);
      elTfTagsGroup.querySelectorAll(".tag-chip").forEach((b) => {
        b.classList.toggle("active", tagSet.has(b.dataset.tag));
      });
    }
    if (elBtnSaveTrade) elBtnSaveTrade.textContent = "수정 저장";
    elTradeForm.classList.remove("hidden");
    setPickStep(0);
    if (elPickHint) elPickHint.textContent = "수정 중 · 마커를 드래그하거나 태그·메모를 수정하세요";
    recomputeDraftMetrics();
  }

  // Trade form & filter event bindings
  if (elBtnNewTrade && elTradeForm) {
    elBtnNewTrade.addEventListener("click", async () => {
      const willOpen = elTradeForm.classList.contains("hidden") || tradeState.editingId !== null;
      if (willOpen && state.timeframe !== "1m") {
        await switchTimeframe("1m", true);
      }
      tradeState.editingId = null;
      if (elBtnSaveTrade) elBtnSaveTrade.textContent = "저장";
      elTradeForm.classList.toggle("hidden", !willOpen);
      if (willOpen) {
        resetDraftForm();
        setPickStep(1);
      } else {
        stopTradePicking();
        tradeOverlay.setTrade(null);
      }
    });
  }

  if (elBtnCancelTrade && elTradeForm) {
    elBtnCancelTrade.addEventListener("click", () => {
      tradeState.editingId = null;
      if (elBtnSaveTrade) elBtnSaveTrade.textContent = "저장";
      elTradeForm.classList.add("hidden");
      stopTradePicking();
      tradeOverlay.setTrade(null);
    });
  }

  if (elBtnRepick) {
    elBtnRepick.addEventListener("click", () => {
      const prevEditId = tradeState.editingId;
      const prevTags = elTfTagsGroup
        ? [...elTfTagsGroup.querySelectorAll(".tag-chip.active")].map((b) => b.dataset.tag)
        : [];
      const prevMemo = elTfMemo ? elTfMemo.value : "";
      resetDraftForm();
      tradeState.editingId = prevEditId;
      if (prevEditId) {
        if (elTfMemo) elTfMemo.value = prevMemo;
        if (elTfTagsGroup) {
          const s = new Set(prevTags);
          elTfTagsGroup.querySelectorAll(".tag-chip").forEach((b) => b.classList.toggle("active", s.has(b.dataset.tag)));
        }
      }
      setPickStep(1);
    });
  }

  if (elTfSideGroup) {
    elTfSideGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-side]");
      if (!btn || !tradeState.draft) return;
      tradeState.draft.side = btn.dataset.side;
      syncSideButtons(btn.dataset.side);
      recomputeDraftMetrics();
    });
  }

  if (elTfTagsGroup) {
    elTfTagsGroup.addEventListener("click", (e) => {
      const btn = e.target.closest(".tag-chip");
      if (!btn) return;
      btn.classList.toggle("active");
    });
  }

  function toDbTradeRow(record, userId) {
    return {
      id: record.id,
      user_id: userId,
      side: record.side || "long",
      entry_ts: record.entry_ts,
      entry_price: record.entry_price,
      exit_ts: record.exit_ts || record.entry_ts,
      exit_price: record.exit_price,
      qty: record.qty || 1,
      pnl_pt: record.pnl_pt ?? 0,
      mfe_pt: record.mfe_pt ?? null,
      mae_pt: record.mae_pt ?? null,
      duration_min: record.duration_min || 1,
      session: record.session || "other",
      ema_pos: record.ema_pos || null,
      tags: Array.isArray(record.tags) ? record.tags : [],
      memo: record.memo || "",
      chunk_entry: record.chunk_entry ?? null,
      chunk_exit: record.chunk_exit ?? null,
      created_at: record.created_at || new Date().toISOString(),
    };
  }

  async function syncTradesFromCloud() {
    if (!supabaseClient || !currentUser) {
      loadTradesFromStorage();
      tradeState.selectedIdx = -1;
      renderTradesList();
      return;
    }
    try {
      const { data, error } = await supabaseClient
        .from("trades")
        .select("*")
        .order("entry_ts", { ascending: false });
      if (error) throw error;

      // Auto-migrate existing local trades into Supabase on first login if DB is empty
      if (Array.isArray(data) && data.length === 0) {
        loadTradesFromStorage();
        if (tradeState.items.length > 0) {
          const rows = tradeState.items.map((tr) => toDbTradeRow(tr, currentUser.id));
          const { error: upErr } = await supabaseClient.from("trades").upsert(rows, { onConflict: "id" });
          if (!upErr) {
            renderTradesList();
            return;
          }
        }
      }

      tradeState.items = Array.isArray(data) ? data : [];
      tradeState.selectedIdx = -1;
      renderTradesList();
    } catch (err) {
      console.error("Failed to sync trades from Supabase:", err);
      loadTradesFromStorage();
      renderTradesList();
    }
  }

  if (elTradeForm) {
    elTradeForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      recomputeDraftMetrics();
      const d = tradeState.draft;
      if (!d || d.entry_price == null || d.exit_price == null || Number.isNaN(d.entry_price) || Number.isNaN(d.exit_price)) {
        if (elPickHint) elPickHint.textContent = "차트에서 진입·청산 캔들을 먼저 클릭해주세요";
        return;
      }
      // Fallback timestamps if user typed prices manually without clicking chart
      if (!d.entry_ts && state.adjCandles.length > 0) {
        const last = state.adjCandles[state.adjCandles.length - 1];
        d.entry_ts = last.time;
        d.exit_ts = last.time;
        d.session = classifyTradeSession(last.time);
        d.chunk_entry = findChunkForTs(last.time);
        d.chunk_exit = d.chunk_entry;
      }
      const tags = elTfTagsGroup
        ? [...elTfTagsGroup.querySelectorAll(".tag-chip.active")].map((b) => b.dataset.tag)
        : [];
      const isEditing = Boolean(tradeState.editingId);
      const existing = isEditing ? tradeState.items.find((t) => t.id === tradeState.editingId) : null;
      const record = {
        id: isEditing ? tradeState.editingId : `tr_${Date.now()}`,
        side: d.side,
        entry_ts: d.entry_ts,
        entry_price: d.entry_price,
        exit_ts: d.exit_ts || d.entry_ts,
        exit_price: d.exit_price,
        qty: d.qty || 1,
        pnl_pt: d.pnl_pt ?? 0,
        mfe_pt: d.mfe_pt,
        mae_pt: d.mae_pt,
        duration_min: d.duration_min || 1,
        session: d.session || "other",
        ema_pos: d.ema_pos || null,
        tags,
        memo: elTfMemo ? elTfMemo.value.trim() : "",
        chunk_entry: d.chunk_entry ?? findChunkForTs(d.entry_ts),
        chunk_exit: d.chunk_exit ?? findChunkForTs(d.exit_ts || d.entry_ts),
        created_at: existing && existing.created_at ? existing.created_at : new Date().toISOString(),
      };

      if (supabaseClient && currentUser) {
        const dbRow = toDbTradeRow(record, currentUser.id);
        const { error } = isEditing
          ? await supabaseClient.from("trades").update(dbRow).eq("id", record.id)
          : await supabaseClient.from("trades").insert(dbRow);
        if (error) {
          console.error("Failed to save trade to Supabase:", error);
          if (elPickHint) elPickHint.textContent = `DB 저장 실패: ${error.message}`;
          return;
        }
      }

      if (isEditing) {
        tradeState.items = tradeState.items.map((t) => (t.id === record.id ? record : t));
      } else {
        tradeState.items.unshift(record);
      }
      if (!supabaseClient || !currentUser) {
        saveTradesToStorage();
      }

      tradeState.editingId = null;
      if (elBtnSaveTrade) elBtnSaveTrade.textContent = "저장";
      elTradeForm.classList.add("hidden");
      stopTradePicking();
      tradeState.selectedIdx = tradeState.items.findIndex((t) => t.id === record.id);
      renderTradesList();
      tradeOverlay.setTrade(record);
    });
  }

  const elTradesResGroup = document.getElementById("trades-res-group");
  if (elTradesResGroup) {
    elTradesResGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-res]");
      if (!btn) return;
      elTradesResGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      tradeState.filterRes = btn.dataset.res;
      tradeState.selectedIdx = -1;
      renderTradesList();
    });
  }

  const elTradesSessGroup = document.getElementById("trades-sess-group");
  if (elTradesSessGroup) {
    elTradesSessGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-sess]");
      if (!btn) return;
      elTradesSessGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      tradeState.filterSess = btn.dataset.sess;
      tradeState.selectedIdx = -1;
      renderTradesList();
    });
  }

  if (elTradesList) {
    elTradesList.addEventListener("click", (e) => {
      const editBtn = e.target.closest("button[data-edit]");
      if (editBtn) {
        e.stopPropagation();
        startEditTrade(Number(editBtn.dataset.edit));
        return;
      }
      const delBtn = e.target.closest("button[data-del]");
      if (delBtn) {
        e.stopPropagation();
        const delId = delBtn.dataset.del;
        tradeState.expandedMemoIds.delete(delId);
        tradeState.items = tradeState.items.filter((t) => t.id !== delId);
        if (supabaseClient && currentUser) {
          supabaseClient
            .from("trades")
            .delete()
            .eq("id", delId)
            .then(({ error }) => {
              if (error) console.error("Failed to delete trade from Supabase:", error);
            });
        } else {
          saveTradesToStorage();
        }
        tradeState.selectedIdx = -1;
        tradeOverlay.setTrade(null);
        renderTradesList();
        return;
      }
      const memoBtn = e.target.closest("button[data-memo-toggle]");
      if (memoBtn) {
        e.stopPropagation();
        const id = memoBtn.dataset.memoToggle;
        const item = memoBtn.closest(".trade-item");
        const drawer = item ? item.querySelector(".trade-memo-drawer") : null;
        if (tradeState.expandedMemoIds.has(id)) {
          tradeState.expandedMemoIds.delete(id);
          memoBtn.classList.remove("open");
          if (drawer) drawer.classList.add("hidden");
        } else {
          tradeState.expandedMemoIds.add(id);
          memoBtn.classList.add("open");
          if (drawer) drawer.classList.remove("hidden");
        }
        return;
      }
      const row = e.target.closest(".trade-row");
      if (!row) return;
      selectTradeForReview(Number(row.dataset.idx));
    });
  }

  // JSON Export / Import backup
  const elBtnExportTrades = document.getElementById("btn-export-trades");
  const elBtnImportTrades = document.getElementById("btn-import-trades");
  const elInputImportTrades = document.getElementById("input-import-trades");

  if (elBtnExportTrades) {
    elBtnExportTrades.addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(tradeState.items, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `prkmn-trades-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  if (elBtnImportTrades && elInputImportTrades) {
    elBtnImportTrades.addEventListener("click", () => elInputImportTrades.click());
    elInputImportTrades.addEventListener("change", async () => {
      const file = elInputImportTrades.files && elInputImportTrades.files[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (Array.isArray(parsed)) {
          if (supabaseClient && currentUser) {
            const rows = parsed.map((tr) => toDbTradeRow(tr, currentUser.id));
            const { error } = await supabaseClient.from("trades").upsert(rows, { onConflict: "id" });
            if (error) console.error("Failed to import trades to Supabase:", error);
            await syncTradesFromCloud();
          } else {
            tradeState.items = parsed;
            saveTradesToStorage();
            tradeState.selectedIdx = -1;
            renderTradesList();
          }
        }
      } catch (err) {
        console.error("Failed to import trades JSON:", err);
      } finally {
        elInputImportTrades.value = "";
      }
    });
  }

  onAuthReadyCallback = () => {
    syncTradesFromCloud();
  };

  loadTradesFromStorage();

  if (supabaseClient) {
    supabaseClient.auth.getSession().then(({ data }) => {
      currentUser = data && data.session ? data.session.user : null;
      updateAuthUI();
      if (currentUser) syncTradesFromCloud();
    });
    supabaseClient.auth.onAuthStateChange((_event, session) => {
      const nextUser = session ? session.user : null;
      const prevId = currentUser ? currentUser.id : null;
      const nextId = nextUser ? nextUser.id : null;
      currentUser = nextUser;
      updateAuthUI();
      if (prevId !== nextId) syncTradesFromCloud();
    });
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (elCtxMenu && !elCtxMenu.classList.contains("hidden")) {
        hideContextMenu();
        return;
      }
      if (loginModal && !loginModal.classList.contains("hidden")) {
        closeLoginModal();
        return;
      }
      if (activePanel !== null) {
        setDrawerState(null);
        return;
      }
    }
    if (activePanel === "search" && patState.filtered.length > 0 && !e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = Math.min(patState.filtered.length - 1, patState.selectedIdx + 1);
        if (next >= patState.visibleCount) {
          patState.visibleCount += 200;
          renderPatternList();
        }
        selectPatternDay(next);
        return;
      }
      if (e.key === "ArrowUp" && patState.selectedIdx > 0) {
        e.preventDefault();
        selectPatternDay(patState.selectedIdx - 1);
        return;
      }
    }
    if (
      activePanel === "trades" &&
      elTradeForm &&
      elTradeForm.classList.contains("hidden") &&
      tradeState.filtered.length > 0 &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey
    ) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = Math.min(tradeState.filtered.length - 1, tradeState.selectedIdx + 1);
        selectTradeForReview(next);
        return;
      }
      if (e.key === "ArrowUp" && tradeState.selectedIdx > 0) {
        e.preventDefault();
        selectTradeForReview(tradeState.selectedIdx - 1);
        return;
      }
    }
    if (e.altKey && (e.key === "r" || e.key === "R")) {
      e.preventDefault();
      resetChartView();
    }
  });

  // =========================================================================
  // Board Panel (Anonymous Free Board via Supabase Public Views & Secure RPCs)
  // =========================================================================
  const BOARD_NICK_KEY = "prkmn-board-nick";
  const boardState = {
    posts: [],
    currentPost: null,
    comments: [],
    searchQuery: "",
    draftImages: [],     // array of uploaded public image URLs (max 5)
    uploadingImg: false,
    editingPostId: null, // non-null when editing an existing post
    editingIsMember: false,
  };

  const elBoardPaneMain = document.getElementById("board-pane-main");
  const elBoardSearch = document.getElementById("board-search");
  const elBoardList = document.getElementById("board-list");
  const elBoardWriteForm = document.getElementById("board-write-form");
  const elBfHeading = document.getElementById("bf-heading");
  const elBtnSubmitPost = document.getElementById("btn-submit-post");
  const elBtnNewPost = document.getElementById("btn-new-post");
  const elBtnCancelPost = document.getElementById("btn-cancel-post");
  const elBtnBoardCloseWrite = document.getElementById("btn-board-close-write");
  const elBtnBoardCloseDetail = document.getElementById("btn-board-close-detail");
  const elBfAuthor = document.getElementById("bf-author");
  const elBfPassword = document.getElementById("bf-password");
  const elBfTitle = document.getElementById("bf-title");
  const elBfContent = document.getElementById("bf-content");
  const elBfImagesPreview = document.getElementById("bf-images-preview");
  const elBtnAttachImg = document.getElementById("btn-attach-img");
  const elBfImgFile = document.getElementById("bf-img-file");
  const elBfStatus = document.getElementById("bf-status");

  const elBoardDetailWrap = document.getElementById("board-detail-wrap");
  const elBdDelPw = document.getElementById("bd-del-pw");
  const elBtnBoardEditPost = document.getElementById("btn-board-edit-post");
  const elBtnBoardDelPost = document.getElementById("btn-board-del-post");
  const elBdStatus = document.getElementById("bd-status");
  const elBdTitle = document.getElementById("bd-title");
  const elBdAuthor = document.getElementById("bd-author");
  const elBdDate = document.getElementById("bd-date");
  const elBdContent = document.getElementById("bd-content");
  const elBdImages = document.getElementById("bd-images");
  const elBdCmtCnt = document.getElementById("bd-cmt-cnt");
  const elBdComments = document.getElementById("bd-comments");
  const elBoardCmtForm = document.getElementById("board-cmt-form");
  const elBcAuthor = document.getElementById("bc-author");
  const elBcPassword = document.getElementById("bc-password");
  const elBcContent = document.getElementById("bc-content");
  const elBcStatus = document.getElementById("bc-status");

  function formatBoardTime(isoStr) {
    if (!isoStr) return "—";
    const sec = Math.floor(new Date(isoStr).getTime() / 1000);
    if (!Number.isFinite(sec)) return "—";
    const p = formatDateParts(sec);
    return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }

  // Switch 2nd pane between "empty" (collapsed 1-col) | "write" (2-col) | "detail" (2-col)
  function setBoardRightMode(mode) {
    const expanded = mode === "write" || mode === "detail";
    if (elBoardPaneMain) elBoardPaneMain.classList.toggle("collapsed", !expanded);
    if (elBoardWriteForm) elBoardWriteForm.classList.toggle("hidden", mode !== "write");
    if (elBoardDetailWrap) elBoardDetailWrap.classList.toggle("hidden", mode !== "detail");
    if (sideDrawer && activePanel === "board") {
      sideDrawer.classList.toggle("board-list-only", !expanded);
      sideDrawer.classList.toggle("board-split", expanded);
    }
    if (mode !== "detail") {
      boardState.currentPost = null;
      if (elBdDelPw) {
        elBdDelPw.classList.add("hidden");
        elBdDelPw.value = "";
      }
      if (elBdStatus) elBdStatus.textContent = "";
      renderBoardList();
    }
  }

  function renderAuthorBadgeHtml(author, isMember) {
    const cls = isMember ? "author-member" : "author-guest";
    const mark = isMember ? '<span class="member-mark" title="로그인 회원">✦</span>' : "";
    return `<span class="author-wrap ${cls}"><span>${escapeHtml(author)}</span>${mark}</span>`;
  }

  function syncBoardAuthInputs() {
    const idName = getCurrentUserIdName();
    const isLoggedIn = Boolean(currentUser && idName);
    const savedNick = localStorage.getItem(BOARD_NICK_KEY) || "";

    if (elBfAuthor) {
      elBfAuthor.readOnly = isLoggedIn;
      if (isLoggedIn) elBfAuthor.value = idName;
      else if (!elBfAuthor.value && savedNick) elBfAuthor.value = savedNick;
    }
    if (elBfPassword) {
      elBfPassword.classList.toggle("hidden", isLoggedIn);
      if (isLoggedIn) elBfPassword.value = "";
    }
    if (elBcAuthor) {
      elBcAuthor.readOnly = isLoggedIn;
      if (isLoggedIn) elBcAuthor.value = idName;
      else if (!elBcAuthor.value && savedNick) elBcAuthor.value = savedNick;
    }
    if (elBcPassword) {
      elBcPassword.classList.toggle("hidden", isLoggedIn);
      if (isLoggedIn) elBcPassword.value = "";
    }
    if (boardState.currentPost && elBtnBoardDelPost) {
      const p = boardState.currentPost;
      const canModify = p.is_member ? Boolean(currentUser && currentUser.id === p.user_id) : true;
      elBtnBoardDelPost.classList.toggle("hidden", !canModify);
      if (elBtnBoardEditPost) elBtnBoardEditPost.classList.toggle("hidden", !canModify);
      if (elBdDelPw) elBdDelPw.classList.add("hidden");
    }
    if (boardState.currentPost) renderBoardComments();
  }

  function renderBoardList() {
    if (!elBoardList) return;
    if (boardState.posts.length === 0) {
      elBoardList.innerHTML = '<div class="empty-state">아직 작성된 글이 없습니다.</div>';
      return;
    }
    const q = boardState.searchQuery.trim().toLowerCase();
    const visiblePosts = q
      ? boardState.posts.filter(
          (p) =>
            (p.title && p.title.toLowerCase().includes(q)) ||
            (p.content && p.content.toLowerCase().includes(q)) ||
            (p.author && p.author.toLowerCase().includes(q))
        )
      : boardState.posts;

    if (visiblePosts.length === 0) {
      elBoardList.innerHTML = '<div class="empty-state">검색 결과가 없습니다.</div>';
      return;
    }
    const curId = boardState.currentPost ? Number(boardState.currentPost.id) : -1;
    const frag = document.createDocumentFragment();
    for (const post of visiblePosts) {
      const row = document.createElement("div");
      row.className = "board-row" + (Number(post.id) === curId ? " selected" : "");
      row.dataset.postId = String(post.id);
      const cmtBadge = post.comment_count > 0 ? `<span class="board-cmt-badge">[${post.comment_count}]</span>` : "";
      row.innerHTML = `
        <div class="board-row-title">
          <span class="board-row-title-text">${escapeHtml(post.title)}</span>
          ${cmtBadge}
        </div>
        <div class="board-row-sub">
          <span class="board-row-author">${renderAuthorBadgeHtml(post.author, post.is_member)}</span>
          <span class="board-row-date mono">${formatBoardTime(post.created_at)}</span>
        </div>
      `;
      frag.appendChild(row);
    }
    elBoardList.innerHTML = "";
    elBoardList.appendChild(frag);
  }

  async function loadBoardPosts() {
    if (!supabaseClient) {
      if (elBoardList) elBoardList.innerHTML = '<div class="empty-state">Supabase 연결이 필요합니다.</div>';
      return;
    }
    try {
      const { data, error } = await supabaseClient
        .from("board_posts_public")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      boardState.posts = Array.isArray(data) ? data : [];
      renderBoardList();
    } catch (err) {
      console.error("Failed to load board posts:", err);
      if (elBoardList) {
        elBoardList.innerHTML = '<div class="empty-state">게시판 테이블(board_schema.sql)을 먼저 실행해주세요.</div>';
      }
    }
  }

  function renderBoardComments() {
    if (!elBdComments) return;
    if (elBdCmtCnt) elBdCmtCnt.textContent = String(boardState.comments.length);
    if (boardState.comments.length === 0) {
      elBdComments.innerHTML = '<div class="news-empty-inline">댓글이 없습니다.</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const c of boardState.comments) {
      const item = document.createElement("div");
      item.className = "board-cmt-item";
      const canDel = c.is_member ? Boolean(currentUser && currentUser.id === c.user_id) : true;
      const delHtml = canDel
        ? `<button class="board-cmt-del" type="button" data-cmt-del="${c.id}" data-cmt-member="${c.is_member ? "1" : "0"}" title="댓글 삭제">&times;</button>`
        : "";
      item.innerHTML = `
        <div class="board-cmt-top">
          <div class="board-cmt-meta">
            ${renderAuthorBadgeHtml(c.author, c.is_member)}
            <span class="board-cmt-time mono">${formatBoardTime(c.created_at)}</span>
          </div>
          ${delHtml}
        </div>
        <div class="board-cmt-body">${escapeHtml(c.content)}</div>
      `;
      frag.appendChild(item);
    }
    elBdComments.innerHTML = "";
    elBdComments.appendChild(frag);
  }

  async function openBoardPost(postId) {
    const post = boardState.posts.find((p) => Number(p.id) === Number(postId));
    if (!post || !supabaseClient) return;
    boardState.currentPost = post;
    setBoardRightMode("detail");
    renderBoardList();

    if (elBdDelPw) {
      elBdDelPw.classList.add("hidden");
      elBdDelPw.value = "";
    }
    if (elBdStatus) elBdStatus.textContent = "";
    if (elBcStatus) elBcStatus.textContent = "";

    if (elBdTitle) elBdTitle.textContent = post.title;
    if (elBdAuthor) elBdAuthor.innerHTML = renderAuthorBadgeHtml(post.author, post.is_member);
    if (elBdDate) elBdDate.textContent = formatBoardTime(post.created_at);
    if (elBdContent) {
      elBdContent.textContent = post.content || "";
      elBdContent.classList.toggle("hidden", !(post.content && post.content.trim()));
    }
    if (elBdImages) {
      const imgs = Array.isArray(post.images) ? post.images.filter((u) => typeof u === "string" && u.startsWith("https://")) : [];
      if (imgs.length > 0) {
        elBdImages.innerHTML = imgs
          .map((u) => `<img src="${escapeHtml(u)}" alt="첨부 이미지" loading="lazy" />`)
          .join("");
        elBdImages.classList.remove("hidden");
      } else {
        elBdImages.innerHTML = "";
        elBdImages.classList.add("hidden");
      }
    }

    syncBoardAuthInputs();
    await refreshCurrentPostComments();
  }

  async function refreshCurrentPostComments() {
    if (!supabaseClient || !boardState.currentPost) return;
    try {
      const { data, error } = await supabaseClient
        .from("board_comments_public")
        .select("*")
        .eq("post_id", boardState.currentPost.id)
        .order("created_at", { ascending: true });
      if (error) throw error;
      boardState.comments = Array.isArray(data) ? data : [];
      renderBoardComments();
    } catch (err) {
      console.error("Failed to load board comments:", err);
    }
  }

  // Auto-refresh board every 15s while Board panel is open and tab is visible
  setInterval(() => {
    if (activePanel !== "board" || document.hidden || !supabaseClient) return;
    if (elBoardWriteForm && !elBoardWriteForm.classList.contains("hidden")) return;
    if (boardState.currentPost) {
      refreshCurrentPostComments();
    } else {
      loadBoardPosts();
    }
  }, 15_000);

  function renderDraftImagePreviews() {
    if (!elBfImagesPreview) return;
    if (boardState.draftImages.length === 0) {
      elBfImagesPreview.innerHTML = "";
      elBfImagesPreview.classList.add("hidden");
      return;
    }
    elBfImagesPreview.classList.remove("hidden");
    elBfImagesPreview.innerHTML = boardState.draftImages
      .map(
        (url, idx) => `
          <div class="board-thumb">
            <img src="${escapeHtml(url)}" alt="첨부 ${idx + 1}" />
            <button class="board-thumb-del" type="button" data-img-idx="${idx}" title="삭제">&times;</button>
          </div>`
      )
      .join("");
  }

  async function compressImageFile(file) {
    if (file.type === "image/gif") return { blob: file, ext: "gif", contentType: "image/gif" };
    return new Promise((resolve) => {
      const img = new Image();
      const objUrl = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        const maxW = 1600;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (w > maxW) {
          h = Math.round((h * maxW) / w);
          w = maxW;
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          (blob) => {
            if (blob) resolve({ blob, ext: "webp", contentType: "image/webp" });
            else resolve({ blob: file, ext: "png", contentType: file.type || "image/png" });
          },
          "image/webp",
          0.86
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        resolve({ blob: file, ext: "png", contentType: file.type || "image/png" });
      };
      img.src = objUrl;
    });
  }

  async function uploadBoardImages(files) {
    if (!supabaseClient || !files || files.length === 0) return;
    const valid = [...files].filter((f) => f && f.type && f.type.startsWith("image/"));
    if (valid.length === 0) return;

    const remaining = 5 - boardState.draftImages.length;
    if (remaining <= 0) {
      if (elBfStatus) elBfStatus.textContent = "이미지는 최대 5장까지 첨부할 수 있습니다.";
      return;
    }

    boardState.uploadingImg = true;
    if (elBfStatus) elBfStatus.textContent = "이미지 업로드 중…";
    try {
      for (const file of valid.slice(0, remaining)) {
        const { blob, ext, contentType } = await compressImageFile(file);
        const name = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const { error } = await supabaseClient.storage
          .from("board-images")
          .upload(name, blob, { contentType, upsert: false });
        if (error) {
          if (elBfStatus) elBfStatus.textContent = `이미지 업로드 실패: ${error.message}`;
          return;
        }
        const { data } = supabaseClient.storage.from("board-images").getPublicUrl(name);
        if (data && data.publicUrl) {
          boardState.draftImages.push(data.publicUrl);
          renderDraftImagePreviews();
        }
      }
      if (elBfStatus) elBfStatus.textContent = "";
    } catch (err) {
      if (elBfStatus) elBfStatus.textContent = "이미지 업로드 중 오류가 발생했습니다.";
    } finally {
      boardState.uploadingImg = false;
    }
  }

  if (elBoardWriteForm) {
    elBoardWriteForm.addEventListener("paste", (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const imgFiles = [];
      for (let i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.startsWith("image/")) {
          const f = items[i].getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length > 0) {
        e.preventDefault();
        uploadBoardImages(imgFiles);
      }
    });
  }

  if (elBtnAttachImg && elBfImgFile) {
    elBtnAttachImg.addEventListener("click", () => elBfImgFile.click());
    elBfImgFile.addEventListener("change", () => {
      if (elBfImgFile.files && elBfImgFile.files.length > 0) {
        uploadBoardImages(elBfImgFile.files);
        elBfImgFile.value = "";
      }
    });
  }

  if (elBfImagesPreview) {
    elBfImagesPreview.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-img-idx]");
      if (!btn) return;
      const idx = Number(btn.dataset.imgIdx);
      boardState.draftImages.splice(idx, 1);
      renderDraftImagePreviews();
    });
  }

  if (elBdImages) {
    elBdImages.addEventListener("click", (e) => {
      const img = e.target.closest("img");
      if (img && img.src) window.open(img.src, "_blank", "noopener,noreferrer");
    });
  }

  if (elBtnNewPost && elBoardWriteForm) {
    elBtnNewPost.addEventListener("click", () => {
      boardState.editingPostId = null;
      boardState.editingIsMember = false;
      boardState.draftImages = [];
      if (elBfHeading) elBfHeading.textContent = "새 글 작성";
      if (elBtnSubmitPost) elBtnSubmitPost.textContent = "등록";
      if (elBfTitle) elBfTitle.value = "";
      if (elBfContent) elBfContent.value = "";
      if (elBfPassword) {
        elBfPassword.value = "";
        elBfPassword.placeholder = "비밀번호 (삭제용)";
      }
      renderDraftImagePreviews();
      setBoardRightMode("write");
      syncBoardAuthInputs();
      if (elBfStatus) elBfStatus.textContent = "";
      if (elBfTitle) elBfTitle.focus({ preventScroll: true });
    });
  }

  if (elBtnBoardEditPost && elBoardWriteForm) {
    elBtnBoardEditPost.addEventListener("click", () => {
      const post = boardState.currentPost;
      if (!post) return;
      const isOwnMember = Boolean(post.is_member && currentUser && currentUser.id === post.user_id);
      boardState.editingPostId = post.id;
      boardState.editingIsMember = isOwnMember;
      boardState.draftImages = Array.isArray(post.images) ? [...post.images] : [];
      if (elBfHeading) elBfHeading.textContent = "글 수정";
      if (elBtnSubmitPost) elBtnSubmitPost.textContent = "수정 저장";
      if (elBfAuthor) {
        elBfAuthor.value = post.author || "";
        elBfAuthor.readOnly = true;
      }
      if (elBfPassword) {
        elBfPassword.value = "";
        elBfPassword.placeholder = "비밀번호 (작성 시 입력한 번호)";
        elBfPassword.classList.toggle("hidden", isOwnMember);
      }
      if (elBfTitle) elBfTitle.value = post.title || "";
      if (elBfContent) elBfContent.value = post.content || "";
      renderDraftImagePreviews();
      setBoardRightMode("write");
      if (elBfStatus) elBfStatus.textContent = "";
      if (elBfTitle) elBfTitle.focus({ preventScroll: true });
    });
  }

  if (elBtnCancelPost && elBoardWriteForm) {
    elBtnCancelPost.addEventListener("click", () => {
      setBoardRightMode("empty");
    });
  }

  if (elBtnBoardCloseWrite) {
    elBtnBoardCloseWrite.addEventListener("click", () => setBoardRightMode("empty"));
  }

  if (elBtnBoardCloseDetail) {
    elBtnBoardCloseDetail.addEventListener("click", () => setBoardRightMode("empty"));
  }

  if (elBoardWriteForm) {
    elBoardWriteForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!supabaseClient) return;
      if (boardState.uploadingImg) {
        if (elBfStatus) elBfStatus.textContent = "이미지 업로드가 끝날 때까지 잠시 기다려주세요.";
        return;
      }
      const isEditing = Boolean(boardState.editingPostId);
      const isLoggedIn = Boolean(currentUser);
      const author = isLoggedIn ? getCurrentUserIdName() : (elBfAuthor ? elBfAuthor.value.trim() : "");
      const needsPw = isEditing ? !boardState.editingIsMember : !isLoggedIn;
      const password = needsPw ? (elBfPassword ? elBfPassword.value : "") : "";
      const title = elBfTitle ? elBfTitle.value.trim() : "";
      const content = elBfContent ? elBfContent.value.trim() : "";
      const hasBody = Boolean(content) || boardState.draftImages.length > 0;

      if (!title || !hasBody || (needsPw && !password) || (!isEditing && !isLoggedIn && !author)) {
        if (elBfStatus) {
          elBfStatus.textContent = needsPw
            ? "필수 항목과 비밀번호를 모두 입력하세요."
            : "제목과 내용(또는 이미지)을 입력하세요.";
        }
        return;
      }
      if (elBfStatus) elBfStatus.textContent = "";
      try {
        let targetId = boardState.editingPostId;
        if (isEditing) {
          const { data: ok, error } = await supabaseClient.rpc("update_board_post", {
            p_id: boardState.editingPostId,
            p_password: password,
            p_title: title,
            p_content: content,
            p_images: boardState.draftImages,
          });
          if (error) {
            if (elBfStatus) elBfStatus.textContent = error.message;
            return;
          }
          if (!ok) {
            if (elBfStatus) elBfStatus.textContent = "비밀번호가 일치하지 않습니다.";
            return;
          }
        } else {
          const { data: newId, error } = await supabaseClient.rpc("create_board_post", {
            p_author: author,
            p_password: password,
            p_title: title,
            p_content: content,
            p_images: boardState.draftImages,
          });
          if (error) {
            if (elBfStatus) elBfStatus.textContent = error.message;
            return;
          }
          targetId = newId;
          if (!isLoggedIn) {
            try { localStorage.setItem(BOARD_NICK_KEY, author); } catch (_) {}
          }
        }

        boardState.editingPostId = null;
        boardState.editingIsMember = false;
        if (elBfTitle) elBfTitle.value = "";
        if (elBfContent) elBfContent.value = "";
        if (elBfPassword) elBfPassword.value = "";
        boardState.draftImages = [];
        renderDraftImagePreviews();
        await loadBoardPosts();
        if (targetId) openBoardPost(targetId);
        else setBoardRightMode("empty");
      } catch (err) {
        if (elBfStatus) elBfStatus.textContent = "등록 중 오류가 발생했습니다.";
      }
    });
  }

  if (elBoardSearch) {
    elBoardSearch.addEventListener("input", () => {
      boardState.searchQuery = elBoardSearch.value;
      renderBoardList();
    });
  }

  if (elBoardList) {
    elBoardList.addEventListener("click", (e) => {
      const row = e.target.closest(".board-row");
      if (!row) return;
      const pid = Number(row.dataset.postId);
      if (boardState.currentPost && Number(boardState.currentPost.id) === pid) {
        setBoardRightMode("empty");
      } else {
        openBoardPost(pid);
      }
    });
  }

  if (elBtnBoardDelPost) {
    elBtnBoardDelPost.addEventListener("click", async () => {
      if (!supabaseClient || !boardState.currentPost) return;
      const isOwnMemberPost = Boolean(
        boardState.currentPost.is_member && currentUser && currentUser.id === boardState.currentPost.user_id
      );
      if (!isOwnMemberPost && elBdDelPw && elBdDelPw.classList.contains("hidden")) {
        elBdDelPw.classList.remove("hidden");
        elBdDelPw.focus({ preventScroll: true });
        return;
      }
      const pw = isOwnMemberPost ? "" : (elBdDelPw ? elBdDelPw.value : "");
      if (!isOwnMemberPost && !pw) {
        if (elBdStatus) elBdStatus.textContent = "삭제할 글의 비밀번호를 입력하세요.";
        return;
      }
      const { data: ok, error } = await supabaseClient.rpc("delete_board_post", {
        p_id: boardState.currentPost.id,
        p_password: pw,
      });
      if (error) {
        if (elBdStatus) elBdStatus.textContent = error.message;
        return;
      }
      if (!ok) {
        if (elBdStatus) elBdStatus.textContent = "비밀번호가 일치하지 않습니다.";
        return;
      }
      setBoardRightMode("empty");
      await loadBoardPosts();
    });
  }

  if (elBoardCmtForm) {
    elBoardCmtForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!supabaseClient || !boardState.currentPost) return;
      const isLoggedIn = Boolean(currentUser);
      const author = isLoggedIn ? getCurrentUserIdName() : (elBcAuthor ? elBcAuthor.value.trim() : "");
      const password = isLoggedIn ? "" : (elBcPassword ? elBcPassword.value : "");
      const content = elBcContent ? elBcContent.value.trim() : "";
      if (!content || (!isLoggedIn && (!author || !password))) {
        if (elBcStatus) {
          elBcStatus.textContent = isLoggedIn
            ? "댓글 내용을 입력하세요."
            : "닉네임, 비밀번호, 댓글 내용을 입력하세요.";
        }
        return;
      }
      if (elBcStatus) elBcStatus.textContent = "";
      const { error } = await supabaseClient.rpc("create_board_comment", {
        p_post_id: boardState.currentPost.id,
        p_author: author,
        p_password: password,
        p_content: content,
      });
      if (error) {
        if (elBcStatus) elBcStatus.textContent = error.message;
        return;
      }
      if (!isLoggedIn) {
        try { localStorage.setItem(BOARD_NICK_KEY, author); } catch (_) {}
      }
      if (elBcContent) elBcContent.value = "";
      if (elBcPassword) elBcPassword.value = "";
      await openBoardPost(boardState.currentPost.id);
    });
  }

  if (elBdComments) {
    elBdComments.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-cmt-del]");
      if (!btn || !supabaseClient || !boardState.currentPost) return;
      const cmtId = Number(btn.dataset.cmtDel);
      const isMemberCmt = btn.dataset.cmtMember === "1";
      let pw = "";
      if (!isMemberCmt) {
        pw = window.prompt("댓글 비밀번호를 입력하세요") || "";
        if (!pw) return;
      }
      const { data: ok, error } = await supabaseClient.rpc("delete_board_comment", {
        p_id: cmtId,
        p_password: pw,
      });
      if (error) {
        if (elBcStatus) elBcStatus.textContent = error.message;
        return;
      }
      if (!ok) {
        if (elBcStatus) elBcStatus.textContent = "비밀번호가 일치하지 않습니다.";
        return;
      }
      await openBoardPost(boardState.currentPost.id);
    });
  }

  // =========================================================================
  // Drawing Tools (Freehand Pencil & Emoji Stickers anchored to chart coords)
  // =========================================================================
  const drawState = {
    tool: null,          // null | "brush" | "emoji"
    activeEmoji: "🔥",
    strokes: [],
    emojis: [],
    history: [],         // [{ type: "stroke" | "emoji" }]
    isDrawing: false,
    activeStroke: null,
  };

  const elToolBrush = document.getElementById("tool-brush");
  const elToolEmoji = document.getElementById("tool-emoji");
  const elToolClearDrawings = document.getElementById("tool-clear-drawings");
  const elEmojiPopover = document.getElementById("emoji-popover");

  function hideEmojiPopover() {
    if (elEmojiPopover) elEmojiPopover.classList.add("hidden");
  }

  function setDrawTool(tool) {
    drawState.tool = tool;
    if (elToolBrush) elToolBrush.classList.toggle("active", tool === "brush");
    if (elToolEmoji) elToolEmoji.classList.toggle("active", tool === "emoji");
    if (elChartStage) elChartStage.classList.toggle("drawing-mode", tool !== null);
    chart.applyOptions({
      handleScroll: { pressedMouseMove: tool !== "brush" },
    });
  }

  function cssToChartPoint(cssX, cssY) {
    const c = state.candles;
    const n = c.length;
    if (n < 2) return null;
    const logical = chart.timeScale().coordinateToLogical(cssX);
    const price = candleSeries.coordinateToPrice(cssY);
    if (logical === null || price === null || Number.isNaN(price)) return null;

    let ts;
    if (logical <= 0) {
      const dt = Math.max(1, c[1].time - c[0].time);
      ts = c[0].time + logical * dt;
    } else if (logical >= n - 1) {
      const dt = Math.max(1, c[n - 1].time - c[n - 2].time);
      ts = c[n - 1].time + (logical - (n - 1)) * dt;
    } else {
      const lo = Math.floor(logical);
      const frac = logical - lo;
      ts = c[lo].time + frac * (c[lo + 1].time - c[lo].time);
    }
    return { ts, price };
  }

  if (elToolBrush) {
    elToolBrush.addEventListener("click", () => {
      hideEmojiPopover();
      setDrawTool(drawState.tool === "brush" ? null : "brush");
    });
  }

  if (elToolEmoji && elEmojiPopover) {
    elToolEmoji.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = elEmojiPopover.classList.contains("hidden");
      if (willOpen) {
        const rect = elToolEmoji.getBoundingClientRect();
        elEmojiPopover.style.top = `${Math.max(46, Math.min(window.innerHeight - 160, rect.top))}px`;
        elEmojiPopover.classList.remove("hidden");
      } else {
        hideEmojiPopover();
        if (drawState.tool === "emoji") setDrawTool(null);
      }
    });

    elEmojiPopover.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-emoji]");
      if (!btn) return;
      drawState.activeEmoji = btn.dataset.emoji;
      hideEmojiPopover();
      setDrawTool("emoji");
    });

    window.addEventListener("mousedown", (e) => {
      if (!elEmojiPopover.classList.contains("hidden") && !elEmojiPopover.contains(e.target) && e.target !== elToolEmoji && !elToolEmoji.contains(e.target)) {
        hideEmojiPopover();
      }
    });
  }

  if (elToolClearDrawings) {
    elToolClearDrawings.addEventListener("click", () => {
      hideEmojiPopover();
      drawState.strokes = [];
      drawState.emojis = [];
      drawState.history = [];
      drawingOverlay.setDrawings(drawState.strokes, drawState.emojis);
    });
  }

  if (elChart) {
    elChart.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !drawState.tool || tradeState.pickStep > 0) return;
      const rect = elChart.getBoundingClientRect();
      const pt = cssToChartPoint(e.clientX - rect.left, e.clientY - rect.top);
      if (!pt) return;

      if (drawState.tool === "brush") {
        e.preventDefault();
        drawState.isDrawing = true;
        const stroke = { color: "#e5ece7", width: 2, points: [pt] };
        drawState.activeStroke = stroke;
        drawState.strokes.push(stroke);
        drawState.history.push({ type: "stroke" });
        drawingOverlay.setDrawings(drawState.strokes, drawState.emojis);
      } else if (drawState.tool === "emoji") {
        e.preventDefault();
        drawState.emojis.push({ ts: pt.ts, price: pt.price, char: drawState.activeEmoji });
        drawState.history.push({ type: "emoji" });
        drawingOverlay.setDrawings(drawState.strokes, drawState.emojis);
      }
    });

    elChart.addEventListener("mousemove", (e) => {
      if (!drawState.isDrawing || !drawState.activeStroke) return;
      const rect = elChart.getBoundingClientRect();
      const pt = cssToChartPoint(e.clientX - rect.left, e.clientY - rect.top);
      if (!pt) return;
      drawState.activeStroke.points.push(pt);
      drawingOverlay.requestRedraw();
    });

    window.addEventListener("mouseup", () => {
      if (!drawState.isDrawing) return;
      drawState.isDrawing = false;
      drawState.activeStroke = null;
    });
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideEmojiPopover();
      if (drawState.tool) {
        setDrawTool(null);
        return;
      }
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z")) {
      const tag = document.activeElement ? document.activeElement.tagName : "";
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      const last = drawState.history.pop();
      if (!last) return;
      e.preventDefault();
      if (last.type === "stroke") drawState.strokes.pop();
      else if (last.type === "emoji") drawState.emojis.pop();
      drawingOverlay.setDrawings(drawState.strokes, drawState.emojis);
    }
  });

  // =========================================================================
  // CISD Scanner Panel (Swing SL 1:3+ R:R Historical Setups)
  // =========================================================================
  const cisdState = {
    byTf: null,
    tf: "1m",        // 1m only
    side: "all",     // "all" | "long" | "short"
    sess: "all",     // "all" | "asia" | "london" | "ny_am" | "ny_pm"
    minRr: 3,        // 3 | 4 | 5 | 7
    filtered: [],
    visibleCount: 150,
    selectedIdx: -1,
  };

  const elCisdResults = document.getElementById("cisd-results");
  const elCisdTfGroup = document.getElementById("cisd-tf-group");
  const elCisdSideGroup = document.getElementById("cisd-side-group");
  const elCisdSessGroup = document.getElementById("cisd-sess-group");
  const elCisdRrGroup = document.getElementById("cisd-rr-group");

  async function ensureCisdData() {
    if (cisdState.byTf !== null) return true;
    setLoading(true);
    try {
      const res = await fetch(`/data/cisd_index.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status} for cisd_index.json`);
      const data = await res.json();
      cisdState.byTf = data.byTf || {};
      applyCisdFilters();
      return true;
    } catch (err) {
      console.error("Failed to load CISD index:", err);
      if (elCisdResults) {
        elCisdResults.innerHTML = '<div class="empty-state">CISD 데이터를 불러오지 못했습니다.</div>';
      }
      return false;
    } finally {
      setLoading(false);
    }
  }

  function applyCisdFilters() {
    if (!cisdState.byTf) return;
    const base = cisdState.byTf[cisdState.tf] || [];
    cisdState.filtered = base.filter((ev) => {
      if (cisdState.side !== "all" && ev.side !== cisdState.side) return false;
      if (cisdState.sess !== "all" && ev.sess !== cisdState.sess) return false;
      if (ev.rr < cisdState.minRr) return false;
      return true;
    });
    cisdState.visibleCount = 150;
    cisdState.selectedIdx = -1;
    renderCisdList();
  }

  function renderCisdList() {
    if (!elCisdResults) return;
    const list = cisdState.filtered;
    if (list.length === 0) {
      elCisdResults.innerHTML = '<div class="empty-state">조건에 맞는 CISD 구간이 없습니다.</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    const limit = Math.min(list.length, cisdState.visibleCount);
    for (let i = 0; i < limit; i++) {
      const ev = list[i];
      const row = document.createElement("div");
      row.className = "cisd-row" + (cisdState.selectedIdx === i ? " selected" : "");
      row.dataset.idx = String(i);

      const p = formatDateParts(ev.ts);
      const dtStr = `${p.year.slice(2)}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
      const sideLabel = ev.side === "short" ? "Short" : "Long";
      const sideCls = ev.side === "short" ? "res-neg" : "res-pos";
      const sessLabel = TRADE_SESS_LABELS[ev.sess] || "—";

      row.innerHTML = `
        <span class="mono">${dtStr}</span>
        <span class="${sideCls}">${sideLabel}</span>
        <span class="res-sub">${sessLabel}</span>
        <span class="mono res-sub">-${ev.risk.toFixed(0)}pt</span>
        <span class="mono cisd-rr">${ev.rr.toFixed(1)}R</span>
      `;
      frag.appendChild(row);
    }

    if (limit < list.length) {
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "load-more-btn";
      moreBtn.textContent = `더 보기 (${limit} / ${list.length.toLocaleString()})`;
      moreBtn.addEventListener("click", () => {
        cisdState.visibleCount += 200;
        renderCisdList();
      });
      frag.appendChild(moreBtn);
    }

    elCisdResults.innerHTML = "";
    elCisdResults.appendChild(frag);
  }

  async function selectCisdEvent(idx) {
    if (idx < 0 || idx >= cisdState.filtered.length || !state.manifest) return;
    const ev = cisdState.filtered[idx];
    cisdState.selectedIdx = idx;

    if (elCisdResults) {
      let selEl = null;
      elCisdResults.querySelectorAll(".cisd-row").forEach((r) => {
        const isMatch = Number(r.dataset.idx) === idx;
        r.classList.toggle("selected", isMatch);
        if (isMatch) selEl = r;
      });
      if (selEl) selEl.scrollIntoView({ block: "nearest" });
    }

    // Switch chart to the CISD event's timeframe without resetting view
    if (state.timeframe !== ev.tf) {
      await switchTimeframe(ev.tf, false);
    }

    const totalChunks = state.manifest.chunks.length;
    const padChunks = ev.tf === "15m" ? 1 : 0;
    const c0 = Math.max(0, ev.chunk - padChunks);
    const c1 = Math.min(totalChunks - 1, ev.chunk + 1);
    const alreadyLoaded = c0 >= state.loadedStartChunk && c1 <= state.loadedEndChunk;
    if (!alreadyLoaded) {
      setLoading(true);
      try {
        let allCandles = [];
        let allEmas = [];
        for (let ci = c0; ci <= c1; ci++) {
          const { candles, emas } = await fetchChunk(ci);
          allCandles = allCandles.concat(candles);
          allEmas = allEmas.concat(emas);
        }
        state.loadedStartChunk = c0;
        state.loadedEndChunk = c1;
        state.adjCandles = allCandles;
        state.adjEmas = allEmas;
        renderAllSeries();
      } finally {
        setLoading(false);
      }
    }

    patternHighlight.setDay(null);
    cisdOverlay.setEvent(ev);

    const candles = state.candles;
    const endTargetTs = ev.maxTs || ev.hit3Ts;
    let eIdx = -1;
    let hIdx = -1;
    for (let i = 0; i < candles.length; i++) {
      const t = candles[i].time;
      if (eIdx < 0 && t >= ev.ts) eIdx = i;
      if (t <= endTargetTs) hIdx = i;
    }
    if (eIdx < 0) return;
    if (hIdx < eIdx) hIdx = eIdx + 12;

    const span = Math.max(50, (hIdx - eIdx + 1) * 2.4);
    const center = (eIdx + hIdx) * 0.5;
    const fromBar = center - span * 0.5;
    const toBar = center + span * 0.5;

    const priceAxisW = 68;
    const plotW = Math.max(300, elChart.clientWidth - priceAxisW);
    const drawerOpen = sideDrawer && sideDrawer.classList.contains("open");
    const drawerW = drawerOpen ? sideDrawer.offsetWidth : 0;
    const visibleW = Math.max(160, plotW - drawerW);
    const targetPx = visibleW * 0.80;
    const barPx = targetPx / span;
    const padLeft = (drawerW + visibleW * 0.10) / barPx;
    const padRight = (visibleW * 0.10) / barPx;

    chart.priceScale("right").applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.18, bottom: 0.18 },
    });
    chart.timeScale().setVisibleLogicalRange({
      from: fromBar - padLeft,
      to: toBar + padRight,
    });
  }

  if (elCisdTfGroup) {
    elCisdTfGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-tf]");
      if (!btn) return;
      cisdState.tf = btn.dataset.tf;
      applyCisdFilters();
    });
  }
  if (elCisdSideGroup) {
    elCisdSideGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-side]");
      if (!btn) return;
      elCisdSideGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      cisdState.side = btn.dataset.side;
      applyCisdFilters();
    });
  }
  if (elCisdSessGroup) {
    elCisdSessGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-sess]");
      if (!btn) return;
      elCisdSessGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      cisdState.sess = btn.dataset.sess;
      applyCisdFilters();
    });
  }
  if (elCisdRrGroup) {
    elCisdRrGroup.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-rr]");
      if (!btn) return;
      elCisdRrGroup.querySelectorAll(".mfilter-btn").forEach((b) => b.classList.toggle("active", b === btn));
      cisdState.minRr = Number(btn.dataset.rr) || 3;
      applyCisdFilters();
    });
  }
  if (elCisdResults) {
    elCisdResults.addEventListener("click", (e) => {
      const row = e.target.closest(".cisd-row");
      if (!row) return;
      selectCisdEvent(Number(row.dataset.idx));
    });
  }

  window.addEventListener("keydown", (e) => {
    if (activePanel !== "cisd" || cisdState.filtered.length === 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = Math.min(cisdState.filtered.length - 1, cisdState.selectedIdx + 1);
      if (next >= cisdState.visibleCount) {
        cisdState.visibleCount = next + 100;
        renderCisdList();
      }
      selectCisdEvent(next);
    } else if (e.key === "ArrowUp" && cisdState.selectedIdx > 0) {
      e.preventDefault();
      selectCisdEvent(cisdState.selectedIdx - 1);
    }
  });

  loadInitial();
})();
