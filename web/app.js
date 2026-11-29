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
    svpPoc: "#e91e63",
    svpVaLine: "#767779",
    svpVaUp: "#195a65",
    svpVaDown: "#68253f",
    svpUp: "#16363e",
    svpDown: "#3d1b2a",
    sessAsia: "#131c33",
    sessLondon: "#311517",
    sessNyAm: "#0e2420",
    sessNyPm: "#2e1732",
  };

  // Killzone / Session Boxes in America/New_York (ET) minutes from midnight
  const SESSION_DEFS = [
    { id: "asia", startMin: 20 * 60, endMin: 24 * 60, color: COLORS.sessAsia },       // 20:00 - 00:00 ET
    { id: "london", startMin: 2 * 60, endMin: 5 * 60, color: COLORS.sessLondon },    // 02:00 - 05:00 ET
    { id: "ny_am", startMin: 9 * 60 + 30, endMin: 11 * 60, color: COLORS.sessNyAm }, // 09:30 - 11:00 ET
    { id: "ny_pm", startMin: 13 * 60, endMin: 16 * 60 + 30, color: COLORS.sessNyPm },// 13:00 - 16:30 ET
  ];

  const SVP_ROWS = 100;
  const SVP_VALUE_AREA_PCT = 0.70;
  const SVP_WIDTH_RATIO = 0.30;

  const CHUNK_SIZE = 6000;
  const LOAD_THRESHOLD = 1000;
  const TIMEZONE = "Asia/Seoul";

  const state = {
    candles: [],
    emas: [],
    hasMoreLeft: false,
    hasMoreRight: false,
    loading: false,
  };

  const elChart = document.getElementById("chart-container");
  const elLoading = document.getElementById("loading-pill");

  function formatDateParts(unixSec) {
    const d = new Date(unixSec * 1000);
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: TIMEZONE,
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
      scaleMargins: { top: 0.08, bottom: 0.08 },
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

  // Vertical dashed day/session separator primitive (CME Globex session break: 18:00 ET)
  const etDateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  function getTradingDayKey(unixSec) {
    // Shift +6h so 18:00 ET rolls over to the next trading day (matches TradingView NQ1! Session Breaks)
    return etDateFmt.format(new Date((unixSec + 6 * 3600) * 1000));
  }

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

  // Helper: get America/New_York (ET) hour & minute for session box classification
  const etTimeFmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  function getEtMinutes(unixSec) {
    const str = etTimeFmt.format(new Date(unixSec * 1000)); // "HH:MM"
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

  // Shared helper: compute exact CSS X mapping from visible candles via timeToCoordinate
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

  // Session Boxes Primitive (Asia / London / NY AM / NY PM) — drawn behind SVP & candles
  class SessionBoxPrimitive {
    constructor() {
      this._chart = null;
      this._series = null;
      this._requestUpdate = null;
      this._candles = [];
      this._boxes = [];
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
              if (!self._chart || !self._series || self._boxes.length === 0) return;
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

  // Attach in back-to-front order: Session Boxes -> Day Separator -> Session Volume Profile
  const sessionBoxes = new SessionBoxPrimitive();
  candleSeries.attachPrimitive(sessionBoxes);

  const daySeparator = new DaySeparatorPrimitive();
  candleSeries.attachPrimitive(daySeparator);

  // Session Volume Profile (SVP) Primitive — Row Size 100, 70% Value Area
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

    // TradingView-style 70% Value Area expansion (comparing 2 rows above vs 2 rows below)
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
      this._sessions = [];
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
                !self._chart ||
                !self._series ||
                !self._candles ||
                self._candles.length < 2 ||
                self._sessions.length === 0
              ) {
                return;
              }
              const timeScale = self._chart.timeScale();
              const logicalRange = timeScale.getVisibleLogicalRange();
              if (!logicalRange) return;

              // Derive exact pixel mapping from two visible candles via timeToCoordinate
              const n = self._candles.length;
              let anchorIdx = Math.max(
                0,
                Math.min(n - 2, Math.floor((logicalRange.from + logicalRange.to) * 0.5))
              );
              let anchorX = timeScale.timeToCoordinate(self._candles[anchorIdx].time);
              let nextX = timeScale.timeToCoordinate(self._candles[anchorIdx + 1].time);

              if (anchorX === null || nextX === null) {
                // Fallback: scan visible range for any two adjacent bars with valid coordinates
                const lo = Math.max(0, Math.floor(logicalRange.from));
                const hi = Math.min(n - 2, Math.ceil(logicalRange.to));
                for (let k = lo; k <= hi; k++) {
                  const x0 = timeScale.timeToCoordinate(self._candles[k].time);
                  const x1 = timeScale.timeToCoordinate(self._candles[k + 1].time);
                  if (x0 !== null && x1 !== null) {
                    anchorIdx = k;
                    anchorX = x0;
                    nextX = x1;
                    break;
                  }
                }
              }
              if (anchorX === null || nextX === null) return;
              const barStep = nextX - anchorX;
              if (!(barStep > 0)) return;

              const idxToCssX = (idx) => anchorX + (idx - anchorIdx) * barStep;

              target.useBitmapCoordinateSpace((scope) => {
                const ctx = scope.context;
                const hRatio = scope.horizontalPixelRatio;
                const vRatio = scope.verticalPixelRatio;
                const viewW = scope.bitmapSize.width;

                ctx.save();

                for (let s = 0; s < self._sessions.length; s++) {
                  const prof = self._sessions[s];
                  // Skip sessions completely outside visible logical range
                  if (prof.endIdx < logicalRange.from - 2 || prof.startIdx > logicalRange.to + 2) {
                    continue;
                  }

                  const xStart = idxToCssX(prof.startIdx - 0.5) * hRatio;
                  const xEnd = idxToCssX(prof.endIdx + 0.5) * hRatio;
                  const sessionWidth = Math.max(0, xEnd - xStart);
                  if (sessionWidth < 2) continue;

                  const maxBarW = sessionWidth * SVP_WIDTH_RATIO;

                  // 1. Draw 100-row histogram bars (Up + Down stacked from left of session)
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

                  // Clip horizontal lines to visible viewport width
                  const lineX0 = Math.max(0, xStart);
                  const lineX1 = Math.min(viewW, xEnd);
                  if (lineX1 <= lineX0) continue;

                  ctx.lineWidth = 1;

                  // 2. VAH & VAL lines (#767779)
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

                  // 3. POC line (#e91e63)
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

  const svpPrimitive = new SessionVolumeProfilePrimitive();
  candleSeries.attachPrimitive(svpPrimitive);

  const resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const { width, height } = entry.contentRect;
      chart.applyOptions({ width, height });
    }
  });
  resizeObserver.observe(elChart);

  function unpackPayload(data) {
    const n = data.t.length;
    const candles = new Array(n);
    const emas = new Array(n);

    for (let i = 0; i < n; i++) {
      const time = data.t[i];
      candles[i] = {
        time,
        open: data.o[i],
        high: data.h[i],
        low: data.l[i],
        close: data.c[i],
        volume: data.v[i],
      };
      emas[i] = {
        time,
        value: data.ema[i],
      };
    }
    return { candles, emas };
  }

  function setLoading(flag) {
    state.loading = flag;
    elLoading.classList.toggle("hidden", !flag);
  }

  async function fetchBars(params = {}) {
    const qs = new URLSearchParams({
      tf: "1m",
      adj: "1",
      limit: String(CHUNK_SIZE),
      ...params,
    });
    const res = await fetch(`/api/bars?${qs.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function loadInitial() {
    if (state.loading) return;
    setLoading(true);
    try {
      const data = await fetchBars();
      const { candles, emas } = unpackPayload(data);

      state.candles = candles;
      state.emas = emas;
      state.hasMoreLeft = data.has_more_left;
      state.hasMoreRight = data.has_more_right;

      candleSeries.setData(state.candles);
      emaSeries.setData(state.emas);
      sessionBoxes.setCandles(state.candles);
      daySeparator.setCandles(state.candles);
      svpPrimitive.setCandles(state.candles);

      if (candles.length > 0) {
        const n = candles.length;
        chart.timeScale().setVisibleLogicalRange({
          from: Math.max(0, n - 180),
          to: n + 8,
        });
      }
    } catch (err) {
      console.error("Failed to load bars:", err);
    } finally {
      setLoading(false);
    }
  }

  async function loadMoreLeft() {
    if (state.loading || !state.hasMoreLeft || state.candles.length === 0) return;
    setLoading(true);
    try {
      const oldestTs = state.candles[0].time;
      const logicalRange = chart.timeScale().getVisibleLogicalRange();
      const data = await fetchBars({ to: String(oldestTs) });
      const { candles, emas } = unpackPayload(data);

      if (candles.length === 0) {
        state.hasMoreLeft = false;
        return;
      }

      const added = candles.length;
      state.candles = candles.concat(state.candles);
      state.emas = emas.concat(state.emas);
      state.hasMoreLeft = data.has_more_left;

      candleSeries.setData(state.candles);
      emaSeries.setData(state.emas);
      sessionBoxes.setCandles(state.candles);
      daySeparator.setCandles(state.candles);
      svpPrimitive.setCandles(state.candles);

      if (logicalRange) {
        chart.timeScale().setVisibleLogicalRange({
          from: logicalRange.from + added,
          to: logicalRange.to + added,
        });
      }
    } catch (err) {
      console.error("Failed to load older bars:", err);
    } finally {
      setLoading(false);
    }
  }

  chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    if (!range || state.loading || state.candles.length === 0) return;
    if (range.from < LOAD_THRESHOLD && state.hasMoreLeft) {
      loadMoreLeft();
    }
  });

  // Alt+R to reset chart scale
  window.addEventListener("keydown", (e) => {
    if (e.altKey && (e.key === "r" || e.key === "R")) {
      e.preventDefault();
      chart.priceScale("right").applyOptions({ autoScale: true });
      if (state.candles.length > 0) {
        const n = state.candles.length;
        chart.timeScale().setVisibleLogicalRange({
          from: Math.max(0, n - 180),
          to: n + 8,
        });
      }
    }
  });

  loadInitial();
})();
