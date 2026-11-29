(() => {
  "use strict";

  const COLORS = {
    bg: "#0f0f0f",
    bull: "#f7f7f7",
    bear: "#8396b1",
    ema: "#089981",
    border: "#1e1e1e",
    text: "#9aa0a6",
    crosshair: "#4a4e57",
    dayBreak: "rgba(200, 204, 212, 0.24)",
    svpPoc: "#da1c5d",
    svpVaLine: "rgba(255, 255, 255, 0.50)",
    svpVaUp: "rgba(38, 198, 218, 0.40)",
    svpVaDown: "rgba(206, 56, 107, 0.40)",
    svpUp: "rgba(38, 198, 218, 0.20)",
    svpDown: "rgba(206, 56, 107, 0.20)",
    sessAsia: "rgba(41, 98, 255, 0.15)",
    sessLondon: "rgba(242, 54, 69, 0.15)",
    sessNyAm: "rgba(8, 153, 129, 0.15)",
    sessNyPm: "rgba(156, 39, 176, 0.15)",
  };

  // Killzone / Session Boxes in America/New_York (ET) minutes from midnight
  const SESSION_DEFS = [
    { id: "asia", startMin: 20 * 60, endMin: 24 * 60, color: COLORS.sessAsia },        // 20:00 - 00:00 ET
    { id: "london", startMin: 2 * 60, endMin: 5 * 60, color: COLORS.sessLondon },     // 02:00 - 05:00 ET
    { id: "ny_am", startMin: 9 * 60 + 30, endMin: 11 * 60, color: COLORS.sessNyAm },  // 09:30 - 11:00 ET
    { id: "ny_pm", startMin: 13 * 60, endMin: 16 * 60 + 30, color: COLORS.sessNyPm }, // 13:00 - 16:30 ET
  ];

  const SVP_ROWS = 100;
  const SVP_VALUE_AREA_PCT = 0.70;
  const SVP_WIDTH_RATIO = 0.30;

  const LOAD_THRESHOLD = 1500;
  const FIELDS_PER_BAR = 7; // 7 x 4 bytes = 28 bytes/bar

  const state = {
    tz: "Asia/Seoul",
    manifest: null,
    nextChunkIdx: -1, // index of next older chunk to load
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
    borderUpColor: COLORS.bull,
    borderDownColor: COLORS.bear,
    wickUpColor: COLORS.bull,
    wickDownColor: COLORS.bear,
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
            color: def.color,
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

                  ctx.fillStyle = box.color;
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

  // Attach in back-to-front order: Session Boxes -> Day Separator -> Session Volume Profile
  const sessionBoxes = new SessionBoxPrimitive();
  candleSeries.attachPrimitive(sessionBoxes);

  const daySeparator = new DaySeparatorPrimitive();
  candleSeries.attachPrimitive(daySeparator);

  const svpPrimitive = new SessionVolumeProfilePrimitive();
  candleSeries.attachPrimitive(svpPrimitive);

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
    const res = await fetch(`/data/${info.file}`);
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
      const res = await fetch("/data/manifest.json");
      if (!res.ok) throw new Error(`HTTP ${res.status} for manifest.json`);
      state.manifest = await res.json();

      let idx = state.manifest.chunks.length - 1;
      if (idx < 0) return;

      // Ensure at least ~5,000 bars (~3.5+ full sessions) are loaded initially
      // (the trailing remainder chunk can be small, e.g. 183 bars)
      let allCandles = [];
      let allEmas = [];
      while (idx >= 0 && allCandles.length < 5000) {
        const { candles, emas } = await fetchChunk(idx);
        allCandles = candles.concat(allCandles);
        allEmas = emas.concat(allEmas);
        idx -= 1;
      }

      state.nextChunkIdx = idx;
      state.adjCandles = allCandles;
      state.adjEmas = allEmas;

      renderAllSeries();
      focusLastCompletedSession();
    } catch (err) {
      console.error("Failed to load initial chart data:", err);
    } finally {
      setLoading(false);
    }
  }

  async function loadMoreLeft() {
    if (state.loading || state.nextChunkIdx < 0) return;
    setLoading(true);
    try {
      const logicalRange = chart.timeScale().getVisibleLogicalRange();
      const { candles, emas } = await fetchChunk(state.nextChunkIdx);
      state.nextChunkIdx -= 1;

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
    if (range.from < LOAD_THRESHOLD && state.nextChunkIdx >= 0) {
      loadMoreLeft();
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

  // Left sidebar & slide-over drawer (Chart / Dashboard / Search / Trades / 인간지표 / Option)
  const navChart = document.getElementById("nav-chart");
  const navButtons = {
    dashboard: document.getElementById("nav-dashboard"),
    search: document.getElementById("nav-search"),
    trades: document.getElementById("nav-trades"),
    human: document.getElementById("nav-human"),
    option: document.getElementById("nav-option"),
  };
  const panelViews = {
    dashboard: document.getElementById("panel-dashboard"),
    search: document.getElementById("panel-search"),
    trades: document.getElementById("panel-trades"),
    human: document.getElementById("panel-human"),
    option: document.getElementById("panel-option"),
  };
  const WIDE_PANELS = new Set(["dashboard", "trades"]);
  const navReset = document.getElementById("nav-reset");
  const sideDrawer = document.getElementById("side-drawer");

  let activePanel = null; // null | "dashboard" | "search" | "trades" | "human" | "option"

  function setDrawerState(panelId) {
    activePanel = panelId;
    const isOpen = panelId !== null;
    if (sideDrawer) {
      if (isOpen) {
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
  }

  function togglePanel(panelId) {
    setDrawerState(activePanel === panelId ? null : panelId);
  }

  if (navChart) navChart.addEventListener("click", () => setDrawerState(null));
  for (const [id, btn] of Object.entries(navButtons)) {
    if (btn) btn.addEventListener("click", () => togglePanel(id));
  }

  // Option panel: timezone & reset view bindings
  const optTimezone = document.getElementById("opt-timezone");
  if (optTimezone) {
    optTimezone.addEventListener("change", () => {
      state.tz = optTimezone.value;
      chart.applyOptions({
        localization: { timeFormatter: (t) => formatCrosshairTime(t) },
        timeScale: { tickMarkFormatter: (t, type) => formatTickMark(t, type) },
      });
    });
  }
  const optResetView = document.getElementById("opt-reset-view");
  if (optResetView) {
    optResetView.addEventListener("click", () => focusLastCompletedSession());
  }

  // Bottom-right floating chat widget
  const chatFab = document.getElementById("chat-fab");
  const chatPopup = document.getElementById("chat-popup");
  const chatForm = document.getElementById("chat-form");
  const chatInput = document.getElementById("chat-input");
  let chatOpen = false;

  function setChatOpen(open) {
    chatOpen = open;
    if (chatPopup) {
      chatPopup.classList.toggle("open", open);
      chatPopup.setAttribute("aria-hidden", open ? "false" : "true");
    }
    if (chatFab) chatFab.classList.toggle("active", open);
    if (open && chatInput) chatInput.focus();
  }

  if (chatFab) chatFab.addEventListener("click", () => setChatOpen(!chatOpen));
  if (chatForm && chatInput) {
    chatForm.addEventListener("submit", (e) => {
      e.preventDefault();
      chatInput.value = "";
    });
  }

  // Shell interactions inside Search & Trades panels
  document.querySelectorAll(".seg-group").forEach((group) => {
    group.addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      group.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
    });
  });

  document.querySelectorAll(".chip-toggle").forEach((chip) => {
    chip.addEventListener("click", () => chip.classList.toggle("active"));
  });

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

  if (navReset) {
    navReset.addEventListener("click", () => {
      focusLastCompletedSession();
    });
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (loginModal && !loginModal.classList.contains("hidden")) {
        closeLoginModal();
        return;
      }
      if (chatOpen) {
        setChatOpen(false);
        return;
      }
      if (activePanel !== null) {
        setDrawerState(null);
        return;
      }
    }
    if (e.altKey && (e.key === "r" || e.key === "R")) {
      e.preventDefault();
      focusLastCompletedSession();
    }
  });

  loadInitial();
})();
