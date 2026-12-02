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

  const state = {
    tz: "Asia/Seoul",
    manifest: null,
    loadedStartChunk: -1,
    loadedEndChunk: -1,
    adjCandles: [],
    adjEmas: [],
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

  function formatDateParts(unixSec) {
    const d = new Date(unixSec * 1000);
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: state.tz,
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
    const p = formatDateParts(unixSec);
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }

  function formatTickMark(unixSec, tickMarkType) {
    const p = formatDateParts(unixSec);
    if (tickMarkType === 0) return p.year;
    if (tickMarkType === 1) return `${p.year}-${p.month}`;
    if (tickMarkType === 2) return `${p.month}-${p.day}`;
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

  // Attach in back-to-front order: Session Boxes -> Day Separator -> Session Volume Profile -> VA Pattern Highlight
  const sessionBoxes = new SessionBoxPrimitive();
  candleSeries.attachPrimitive(sessionBoxes);

  const daySeparator = new DaySeparatorPrimitive();
  candleSeries.attachPrimitive(daySeparator);

  const svpPrimitive = new SessionVolumeProfilePrimitive();
  candleSeries.attachPrimitive(svpPrimitive);

  const patternHighlight = new VaPatternHighlightPrimitive();
  candleSeries.attachPrimitive(patternHighlight);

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

  function renderAllSeries() {
    const built = buildDisplaySeries(state.adjCandles, state.adjEmas, state.useAdj);
    state.candles = built.candles;
    state.emas = built.emas;

    candleSeries.setData(state.candles);
    emaSeries.setData(state.emas);
    sessionBoxes.setCandles(state.candles);
    daySeparator.setCandles(state.candles);
    svpPrimitive.setCandles(state.candles);
    patternHighlight.setCandles(state.candles);
  }

  // Find the last fully completed CME daily session and frame it centered (80% width, 40% height via scaleMargins)
  function focusLastCompletedSession() {
    const candles = state.candles;
    if (!candles || candles.length === 0) return;

    // Group contiguous CME trading day segments
    const segments = [];
    let segStart = 0;
    let curDay = getTradingDayKey(candles[0].time);
    for (let i = 1; i < candles.length; i++) {
      const day = getTradingDayKey(candles[i].time);
      if (day !== curDay) {
        segments.push({ start: segStart, end: i - 1, day: curDay });
        segStart = i;
        curDay = day;
      }
    }
    segments.push({ start: segStart, end: candles.length - 1, day: curDay });

    // Pick the last segment that is a full completed session (>= 1000 1m bars and closed near 16:55+ ET)
    let target = segments[segments.length - 1];
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      const count = seg.end - seg.start + 1;
      const lastEtMin = getEtMinutes(candles[seg.end].time);
      const isClosedNearEnd = lastEtMin >= 16 * 60 + 50 && lastEtMin <= 17 * 60 + 5;
      const hasNextSession = i < segments.length - 1;
      if (count >= 1000 && (hasNextSession || isClosedNearEnd)) {
        target = seg;
        break;
      }
    }

    const len = target.end - target.start + 1;
    // Session occupies 80% of horizontal width centered => 10% padding on each side (0.125 * len)
    const pad = len * 0.125;
    chart.priceScale("right").applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.20, bottom: 0.20 },
    });
    chart.timeScale().setVisibleLogicalRange({
      from: target.start - pad,
      to: target.end + pad,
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

      renderAllSeries();
      focusLastCompletedSession();
      updateLastDateLabel();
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

      const added = candles.length;
      state.adjCandles = candles.concat(state.adjCandles);
      state.adjEmas = emas.concat(state.adjEmas);

      renderAllSeries();

      if (logicalRange) {
        chart.timeScale().setVisibleLogicalRange({
          from: logicalRange.from + added,
          to: logicalRange.to + added,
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
  document.getElementById("toggle-ema").addEventListener("click", (e) => {
    state.showEma = !state.showEma;
    e.currentTarget.classList.toggle("active", state.showEma);
    emaSeries.applyOptions({ visible: state.showEma });
  });

  document.getElementById("toggle-svp").addEventListener("click", (e) => {
    state.showSvp = !state.showSvp;
    e.currentTarget.classList.toggle("active", state.showSvp);
    svpPrimitive.setVisible(state.showSvp);
  });

  document.getElementById("toggle-session").addEventListener("click", (e) => {
    state.showSession = !state.showSession;
    e.currentTarget.classList.toggle("active", state.showSession);
    sessionBoxes.setVisible(state.showSession);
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
    if (range.from < LOAD_THRESHOLD && state.loadedStartChunk > 0) {
      loadMoreLeft();
    } else if (
      state.manifest &&
      range.to > state.candles.length - LOAD_THRESHOLD &&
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

  // Login modal shell
  const btnLogin = document.getElementById("btn-login");
  const loginModal = document.getElementById("login-modal");
  const loginClose = document.getElementById("login-close");
  const loginForm = document.getElementById("login-form");
  const loginEmail = document.getElementById("login-email");
  const loginStatus = document.getElementById("login-status");

  function openLoginModal() {
    if (!loginModal) return;
    if (loginStatus) loginStatus.textContent = "";
    loginModal.classList.remove("hidden");
    if (loginEmail) loginEmail.focus();
  }

  function closeLoginModal() {
    if (!loginModal) return;
    loginModal.classList.add("hidden");
  }

  if (btnLogin) btnLogin.addEventListener("click", openLoginModal);
  if (loginClose) loginClose.addEventListener("click", closeLoginModal);
  if (loginModal) {
    loginModal.addEventListener("click", (e) => {
      if (e.target === loginModal) closeLoginModal();
    });
  }
  if (loginForm) {
    loginForm.addEventListener("submit", (e) => {
      e.preventDefault();
      if (loginStatus) loginStatus.textContent = "인증 연동 준비 중입니다.";
    });
  }

  // Left sidebar & slide-over drawer (Chart / Search / Trades / News / Option)
  const navChart = document.getElementById("nav-chart");
  const navButtons = {
    search: document.getElementById("nav-search"),
    trades: document.getElementById("nav-trades"),
    news: document.getElementById("nav-news"),
    option: document.getElementById("nav-option"),
  };
  const panelViews = {
    search: document.getElementById("panel-search"),
    trades: document.getElementById("panel-trades"),
    news: document.getElementById("panel-news"),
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

  async function pollLatestBars() {
    if (autoPollDisabled || pollingNow || state.loading || !state.manifest) return;
    // Pause polling while browser tab is hidden to avoid unnecessary API usage
    if (document.hidden) return;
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
        // Latest contract has B-ADJ offset = 0, so adj and raw are identical
        if (state.candles !== state.adjCandles) {
          state.candles.push(candle);
          state.emas.push(emaPt);
        }

        candleSeries.update(candle);
        emaSeries.update(emaPt);
        appended = true;
      }

      if (appended) {
        sessionBoxes.setCandles(state.candles);
        daySeparator.setCandles(state.candles);
        svpPrimitive.setCandles(state.candles);
        patternHighlight.setCandles(state.candles);
        updateLastDateLabel();
      }
    } catch (_) {
      // Ignore transient network errors; retry on next 60s tick
    } finally {
      pollingNow = false;
    }
  }

  // Trigger initial poll shortly after boot, then every 60s while tab is visible
  setTimeout(() => {
    pollLatestBars();
    autoPollTimer = setInterval(pollLatestBars, 60_000);
  }, 2500);

  // Immediately catch up missed bars when returning to the tab
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollLatestBars();
  });

  function setDrawerState(panelId) {
    activePanel = panelId;
    const isOpen = panelId !== null;
    if (sideDrawer) {
      if (isOpen) {
        sideDrawer.classList.toggle("medium", panelId === "search");
        sideDrawer.classList.toggle("wide", WIDE_PANELS.has(panelId));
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
    } else if (panelId === "news") {
      ensureNewsData();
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
    if (ev.forecast) vals.push(`예측 ${ev.forecast}`);
    if (ev.previous) vals.push(`이전 ${ev.previous}`);

    el.innerHTML = `
      <div class="news-item-top">
        <span class="news-time mono">${p.hour}:${p.minute}</span>
        <span class="news-ccy${ev.country === "USD" ? " usd" : ""}">${ev.country}</span>
        <span class="news-dots" title="위험도 3레벨"><i></i><i></i><i></i></span>
        <span class="news-eta${eta.soon ? " soon" : ""}">${eta.text}</span>
      </div>
      <div class="news-title">${ev.title}</div>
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
      empty.textContent = "금일 예정된 3레벨 지표가 없습니다.";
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
      empty.textContent = "이번 주 남은 예정 3레벨 지표가 없습니다.";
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
        <span class="res-sub align-c">${ozLabel}</span>
        <span class="res-sub align-r">${czLabel}</span>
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

  if (elSearchResults) {
    elSearchResults.addEventListener("click", (e) => {
      const row = e.target.closest(".pat-row");
      if (!row) return;
      selectPatternDay(Number(row.dataset.idx));
    });
  }

  // Full chart reset: clear Search overlay lines/markers + return to latest completed session (like refresh)
  async function resetChartView() {
    patternHighlight.setDay(null);
    patState.selectedIdx = -1;
    if (elSearchResults) {
      elSearchResults.querySelectorAll(".pat-row").forEach((r) => r.classList.remove("selected"));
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

  const btnNewTrade = document.getElementById("btn-new-trade");
  const btnCancelTrade = document.getElementById("btn-cancel-trade");
  const tradeForm = document.getElementById("trade-form");

  if (btnNewTrade && tradeForm) {
    btnNewTrade.addEventListener("click", () => tradeForm.classList.toggle("hidden"));
  }
  if (btnCancelTrade && tradeForm) {
    btnCancelTrade.addEventListener("click", () => tradeForm.classList.add("hidden"));
  }
  if (tradeForm) {
    tradeForm.addEventListener("submit", (e) => {
      e.preventDefault();
      tradeForm.classList.add("hidden");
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
    if (e.altKey && (e.key === "r" || e.key === "R")) {
      e.preventDefault();
      resetChartView();
    }
  });

  loadInitial();
})();
