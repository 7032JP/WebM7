// SPDX-License-Identifier: MIT
// Copyright (c) 2026 7032 / Naomitsu Tsugiiwa
// =============================================================================
// YM2203 (OPN) FM + SSG Sound Synthesizer
//
// Registers, timers, prescaler and sample output of the chip. The FM sound
// itself comes from FmSynth (opn_fm.js, a port under its own license), one
// sample per 72, 36 or 24 chip clocks as the prescaler is set, and is brought
// to the output rate here.
// The 3 SSG channels are rendered through an embedded PSGCore (psg.js).
// FM and SSG outputs are mixed together into the OPN's output port.
// In FM77AV mode the timers count at the timer reference clock; otherwise
// they count CPU cycles.
// =============================================================================

import { PSGCore, OutputCoupling } from './psg.js';
import { FmSynth } from './opn_fm.js';

// Chip clock. (The ticks of step() are periods of the machine's master clock.)
const CHIP_CLOCK  = 1228800;
// Timer reference clock.
const OPN_TIMER_CLOCK_AV = 1228800;
const SAMPLE_RATE   = 44100;

// -----------------------------------------------------------------------------
// YM2203 timers (registers $24-$27)
// -----------------------------------------------------------------------------

/** Chip clocks per timer A count, and per FM sample, for prescaler setting 0-2 ($2D / $2E / $2F). */
const TIMER_A_UNIT = [72, 36, 24];

/** SSG clock divider for prescaler setting 0-2 ($2D / $2E / $2F). */
const SSG_DIVIDER = [4, 2, 1];

/** Register numbers that pick a prescaler when named on the bus. */
const PRESCALER_BY_NAME = new Map([[0x2D, 0], [0x2E, 1], [0x2F, 2]]);

/**
 * One timer: counts (range - value) units of `scale` timer A counts, then
 * overflows. Its clocks are what advance() receives: chip clocks in FM77AV
 * mode, CPU cycles otherwise.
 */
class OpnTimer {
    constructor(range, scale) {
        this.range = range;    // 1024 for timer A, 256 for timer B
        this.scale = scale;    // 1 for timer A, 16 for timer B
        this.reset();
    }

    reset() {
        this.value = 0;        // NA / NB
        this.load = false;     // $27 LOAD: counting
        this.flagEnable = false; // $27 ENABLE: an overflow sets the flag
        this.elapsed = 0;      // clocks counted in this period
        this.length = 0;       // clocks of this period
    }

    /** Period in clocks with `unit` of them per timer A count. */
    periodFor(unit) {
        return unit * this.scale * (this.range - this.value);
    }

    /** $27 LOAD written: 0 -> 1 starts from the set value; 0 stops. */
    setLoad(on, unit) {
        if (on && !this.load) {
            this.length = this.periodFor(unit);
            this.elapsed = 0;
        }
        this.load = on;
    }

    /** Count `clocks`; returns the overflows. Each one restarts from the value set now. */
    advance(clocks, unit) {
        if (!this.load || this.length <= 0) return 0;
        this.elapsed += clocks;
        let overflows = 0;
        while (this.elapsed >= this.length) {
            this.elapsed -= this.length;
            this.length = this.periodFor(unit);
            overflows++;
        }
        return overflows;
    }
}

// $27, timer control and channel 3 mode. Each timer owns one bit of three
// pairs, timer B one place above timer A:
//   bits 1-0  LOAD    the timer counts while the bit is 1
//   bits 3-2  ENABLE  an overflow sets the timer's status flag
//   bits 5-4  RESET   1 clears the timer's status flag
// and bits 7-6 select the mode of channel 3.
const CTRL_LOAD_SHIFT = 0;
const CTRL_ENABLE_SHIFT = 2;
const CTRL_RESET_SHIFT = 4;
const CTRL_CH3_MODE_SHIFT = 6;

// Channel 3 modes. Any mode but the normal one gives the operators of
// channel 3 their own F-numbers ($A8-$AE); in the CSM mode a timer A
// overflow also keys the channel on.
const CH3_MODE_NORMAL = 0;
const CH3_MODE_CSM = 2;

// Timer counts (registers $24-$26): NA has 10 bits,
// the upper 8 in $24 and the lower 2 in $25; NB is the 8 bits of $26.
// register -> [timer (0 = A, 1 = B), lowest count bit it sets, bit width]
const TIMER_COUNT_FIELDS = new Map([
    [0x24, [0, 2, 8]],
    [0x25, [0, 0, 2]],
    [0x26, [1, 0, 8]],
]);

// -----------------------------------------------------------------------------
// FM samples to output samples
// -----------------------------------------------------------------------------

function gcd(a, b) { return b === 0 ? a : gcd(b, a % b); }

// Times are whole numbers of 1/FM_TIME_UNITS of an FM sample: an output
// sample is fmTimeStep(unit) of them after the one before.
const FM_TIME_UNITS = SAMPLE_RATE * TIMER_A_UNIT[0] / gcd(CHIP_CLOCK, SAMPLE_RATE * TIMER_A_UNIT[0]);
const fmTimeStep = (unit) => FM_TIME_UNITS * CHIP_CLOCK / (SAMPLE_RATE * unit);

// An output sample is the weighted sum of the last FILTER_TAPS FM samples.
// The weights are a low-pass filter (a sinc under a Kaiser window), which
// keeps the mirror images of the sound above half the FM rate out. The FM
// comes out half the filter later: 8 FM samples, 0.5 ms or less.
const FILTER_TAPS = 16;
const FILTER_KAISER_BETA = 6;

/** Modified Bessel function of the first kind, order 0. */
function besselI0(x) {
    let sum = 1;
    for (let term = 1, k = 1; term > sum * 1e-12; k++) {
        term *= (x / (2 * k)) ** 2;
        sum += term;
    }
    return sum;
}

/**
 * Weights for every time between two FM samples: [time * FILTER_TAPS + age of
 * the FM sample]. `width` (0-1) is how much of the FM band passes.
 */
function makeFilter(width) {
    const half = FILTER_TAPS / 2;
    const weights = new Float32Array(FM_TIME_UNITS * FILTER_TAPS);
    const row = new Float64Array(FILTER_TAPS);
    for (let time = 0; time < FM_TIME_UNITS; time++) {
        let sum = 0;
        for (let age = 0; age < FILTER_TAPS; age++) {
            const t = half - age - time / FM_TIME_UNITS;
            const x = Math.PI * width * t;
            const sinc = x === 0 ? 1 : Math.sin(x) / x;
            row[age] = sinc * besselI0(FILTER_KAISER_BETA * Math.sqrt(Math.max(0, 1 - (t / half) ** 2)));
            sum += row[age];
        }
        for (let age = 0; age < FILTER_TAPS; age++) weights[time * FILTER_TAPS + age] = row[age] / sum;
    }
    return weights;
}

const filters = new Map();    // by width, made when first used
function filterFor(unit) {
    const width = Math.min(1, SAMPLE_RATE * unit / CHIP_CLOCK);   // no more than the output rate can hold
    if (!filters.has(width)) filters.set(width, makeFilter(width));
    return filters.get(width);
}

/** Runs an FmSynth and reads it at the output rate. */
class FmOutput {
    constructor(synth) {
        this._synth = synth;
        this._recent = new Float64Array(FILTER_TAPS);
        this._step = 0;
        this.reset();
        this.setChipRate(0, 0);
    }

    reset() {
        this._recent.fill(0);
        this._newest = 0;
        this._silent = FILTER_TAPS;     // zero samples in a row, the newest ones
        this._time = 0;                 // of the last output sample, from the newest FM sample
    }

    /**
     * Prescaler setting `index` from now on, `part` (0-1) of an output sample
     * after the last one. The FM time up to now went by in the old steps, so
     * _time moves to where the new steps lead to the same present.
     */
    setChipRate(index, part) {
        const unit = TIMER_A_UNIT[index], step = fmTimeStep(unit);
        this._time += Math.round((this._step - step) * part);
        this._step = step;
        this._filter = filterFor(unit);
    }

    _runChip() {
        const v = this._synth.sample();
        this._newest = (this._newest + 1) % FILTER_TAPS;
        this._recent[this._newest] = v;
        if (v !== 0) this._silent = 0;
        else if (this._silent < FILTER_TAPS) this._silent++;
    }

    /** The next output sample. */
    next() {
        this._time += this._step;
        while (this._time >= FM_TIME_UNITS) {
            this._time -= FM_TIME_UNITS;
            this._runChip();
        }
        if (this._silent === FILTER_TAPS) return 0;
        const recent = this._recent, filter = this._filter;
        let at = this._newest, sum = 0;
        for (let k = this._time * FILTER_TAPS, end = k + FILTER_TAPS; k < end; k++) {
            sum += recent[at] * filter[k];
            at = at === 0 ? FILTER_TAPS - 1 : at - 1;
        }
        return sum;
    }

    /**
     * Make the FM samples that are due `part` (0-1) of an output sample after
     * the last one, so that a register written now meets the chip in time.
     */
    catchUp(part) {
        const due = Math.floor((this._time + this._step * part) / FM_TIME_UNITS);
        for (let n = 0; n < due; n++) this._runChip();
        if (due > 0) this._time -= due * FM_TIME_UNITS;
    }
}

// =============================================================================
// OPN Class (YM2203)
// =============================================================================

export class OPN {
    constructor() {
        this._fm = new FmSynth();
        this._fmOutput = new FmOutput(this._fm);

        // Embedded SSG section. Receives YM2203 register writes 0x00-0x0F via
        // _storeRegister() and contributes one mixed sample per OPN sample
        // tick in _renderSamples().
        this._ssg = new PSGCore(true);
        this._ssgCoupling = new OutputCoupling();

        this._ch3Mode = CH3_MODE_NORMAL;   // $27 bits 7-6

        // Timers
        this._timerUnit = TIMER_A_UNIT[0];
        this._timerA = new OpnTimer(1024, 1);
        this._timerB = new OpnTimer(256, 16);
        this._timers = [this._timerA, this._timerB];   // in the order of the $27 bits
        this._timerFlags = 0;         // bit 0: timer A overflow, bit 1: timer B overflow

        // Timer clock ratio: OPN_TIMER_CLOCK_AV / tick rate (FM77AV mode).
        // Recomputed in _recomputeTimerRatio() when the tick rate or AV mode changes.
        this._isAV = false;
        this._tickHz = 0;
        this._timerClockRatio = 1.0;

        // Audio output
        this._audioCtx = null;
        this._workletNode = null;
        this._gainNode = null;
        this._volume = 0.5;
        // Sample staging buffer (see psg.js for the same pattern)
        this._sampleBuf = new Float32Array(2048);
        this._sampleLen = 0;

        // Tick accumulator for sample timing. step() receives ticks at the
        // rate given to setTickRate(); one output sample is produced every
        // _cyclesPerSample ticks.
        this._cyclesPerSample = 0;   // ticks per output sample, set by setTickRate()
        this._fmAccum = 0;
        // Samples step() has counted but not made yet. They are made in one
        // call by renderPendingSamples(), before anything that changes the
        // sound (register writes, the CSM key-on, the tick rate) and before
        // the buffer is read, so each one still comes out of the state it
        // had at its own time.
        this._pendingSamples = 0;
        this._renderTmp = new Float64Array(1024);

        // Register file for readback
        this._regs = new Uint8Array(256);

        this.reset();
    }

    /**
     * Set FM77AV mode. The timer count is scaled by the ratio of the OPN
     * timer clock to the tick rate (the master clock).
     */
    setAVMode(isAV) {
        this._isAV = isAV;
        this._recomputeTimerRatio();
    }

    /** Rate of the time units passed to step() (master clock periods). */
    setTickRate(hz) {
        this.renderPendingSamples();
        this._tickHz = hz;
        this._cyclesPerSample = hz / SAMPLE_RATE;
        this._ssg.setTickRate(hz);
        this._recomputeTimerRatio();
    }

    _recomputeTimerRatio() {
        // In FM77AV mode the timers are fed master clock periods (ticks),
        // scaled to the OPN timer clock by this ratio; otherwise they are
        // fed CPU cycles as they are.
        if (this._isAV && this._tickHz > 0) {
            this._timerClockRatio = OPN_TIMER_CLOCK_AV / this._tickHz;
        } else {
            this._timerClockRatio = 1.0;
        }
    }

    // =========================================================================
    // Reset
    // =========================================================================

    reset() {
        this._regs.fill(0);
        this._ch3Mode = CH3_MODE_NORMAL;

        this._timerA.reset();
        this._timerB.reset();
        this._timerFlags = 0;

        // BUSY countdown in the units _advanceTimers() receives (ticks in
        // FM77AV mode, CPU cycles otherwise). Set in writeReg().
        this._busyCycles = 0;

        this._fmAccum = 0;
        // Counted samples are dropped with the buffer below.
        this._pendingSamples = 0;

        // The FM registers ($28 and $30-$B2) to 0.
        this._fm.reset();
        this._fmOutput.reset();
        this._selectPrescaler(0);

        this._sampleLen = 0;

        this._ssg.reset();
        this._ssgCoupling.reset();
    }

    // =========================================================================
    // Register interface (public API)
    // =========================================================================

    /**
     * The bus has named a register. Naming one of PRESCALER_BY_NAME selects
     * the prescaler at once; every other number waits for its data in
     * writeReg().
     */
    selectAddress(addr) {
        const choice = PRESCALER_BY_NAME.get(addr & 0xFF);
        if (choice === undefined) return;
        this.renderPendingSamples();
        this._selectPrescaler(choice);
    }

    writeReg(reg, value) {
        this.renderPendingSamples();
        reg &= 0xFF;
        value &= 0xFF;
        this._regs[reg] = value;

        // BUSY is held for a short period after a register write.
        this._busyCycles = Math.round(83 / this._timerClockRatio);

        this._storeRegister(reg, value);
    }

    /**
     * A register value takes effect: $00-$0F the SSG, $24-$27 the timers,
     * $2D-$2F the prescaler, $28 and $30-$B2 the FM. The rest do nothing.
     */
    _storeRegister(reg, v) {
        if (reg < 0x10) this._ssg._writeReg(reg, v);
        else if (reg >= 0x30 || reg === 0x28) this._fm.write(reg, v);
        else if (PRESCALER_BY_NAME.has(reg)) this._selectPrescaler(PRESCALER_BY_NAME.get(reg));
        else if (reg >= 0x24 && reg <= 0x27) this._writeTimerRegister(reg, v);
    }

    /** Prescaler $2D / $2E / $2F (index 0-2): the FM and SSG clocks and the timer unit. */
    _selectPrescaler(index) {
        this._ssg.setGeneratorRate(2 / SSG_DIVIDER[index]);
        this._fmOutput.setChipRate(index, this._samplePart());
        this._setTimerUnit(TIMER_A_UNIT[index]);
    }

    _isCSMMode() {
        return this._ch3Mode === CH3_MODE_CSM;
    }

    readStatus() {
        const busy = this._busyCycles > 0 ? 0x80 : 0;
        return this._timerFlags | busy;
    }

    get timerAFlag() { return (this._timerFlags & 0x01) !== 0; }
    get timerBFlag() { return (this._timerFlags & 0x02) !== 0; }

    /** A timer flag is set and its ENABLE bit is on (the OPN's IRQ request). */
    get irqAsserted() {
        return (this.timerAFlag && this._timerA.flagEnable) ||
               (this.timerBFlag && this._timerB.flagEnable);
    }

    // =========================================================================
    // Read-only inspection (for a debug view). The level getters first make
    // the samples step() has already counted, then read the state. That
    // splits the rendering at the call; the sound does not depend on where
    // it is split.
    // =========================================================================

    /** Embedded SSG section (a PSGCore). Read-only use. */
    get ssg() { return this._ssg; }

    /**
     * Register file $00-$FF as last written through writeReg(). The live array
     * is returned for cheap polling; callers must treat it as read-only.
     */
    getRegisters() {
        return this._regs;
    }

    /** Per-channel SSG level for A/B/C as 0-15 (see PSGCore.getChannelLevels). */
    getSSGChannelLevels(out) {
        this.renderPendingSamples();
        return this._ssg.getChannelLevels(out);
    }

    /**
     * FM channel output level for channels 1-3, as 0.0-1.0.
     * @param {number[]} [out] optional 3-element array to fill (avoids garbage)
     */
    getFMChannelLevels(out = [0, 0, 0]) {
        this.renderPendingSamples();
        for (let i = 0; i < 3; i++) out[i] = this._fm.channelLevel(i);
        return out;
    }

    // =========================================================================
    // Sample rendering
    // =========================================================================

    /** Add `nsamples` samples of FM and SSG to `buffer`, which holds 16-bit values. */
    _renderSamples(buffer, nsamples) {
        const fm = this._fmOutput, ssg = this._ssg, coupling = this._ssgCoupling;
        for (let n = 0; n < nsamples; n++) {
            const ssgOut = coupling.next(ssg.generateSample()) * 32768;
            buffer[n] += Math.round(fm.next()) + Math.round(ssgOut);
        }
    }

    // =========================================================================
    // Timers
    // =========================================================================

    _advanceTimers(cpuCycles) {
        if (this._busyCycles > 0) {
            this._busyCycles -= cpuCycles;
            if (this._busyCycles < 0) this._busyCycles = 0;
        }

        const clocks = cpuCycles * this._timerClockRatio;
        const unit = this._timerUnit;
        for (let n = this._timerA.advance(clocks, unit); n > 0; n--) this._timerAOverflow();
        if (this._timerB.advance(clocks, unit) > 0 && this._timerB.flagEnable) this._timerFlags |= 0x02;
    }

    /** Timer A overflow: the flag (when enabled), and CSM key-on of channel 3. */
    _timerAOverflow() {
        if (this._timerA.flagEnable) this._timerFlags |= 0x01;
        if (this._isCSMMode()) {
            this.renderPendingSamples();
            this._fm.pulseChannel3();
        }
    }

    /** $24-$26 set a timer count (TIMER_COUNT_FIELDS); $27 is _writeTimerControl. */
    _writeTimerRegister(reg, v) {
        if (reg === 0x27) {
            this._writeTimerControl(v);
            return;
        }
        const [index, low, width] = TIMER_COUNT_FIELDS.get(reg);
        const timer = this._timers[index];
        const field = ((1 << width) - 1) << low;
        timer.value = (timer.value & ~field) | ((v << low) & field);
    }

    /**
     * $27 (see CTRL_LOAD_SHIFT): for each timer its ENABLE, RESET and LOAD
     * bits, then the channel 3 mode. A new set count is used when LOAD
     * goes from 0 to 1 (OpnTimer.setLoad).
     */
    _writeTimerControl(v) {
        for (let i = 0; i < 2; i++) {
            const timer = this._timers[i];
            timer.flagEnable = ((v >> (CTRL_ENABLE_SHIFT + i)) & 1) === 1;
            if ((v >> (CTRL_RESET_SHIFT + i)) & 1) this._timerFlags &= ~(1 << i);
            timer.setLoad(((v >> (CTRL_LOAD_SHIFT + i)) & 1) === 1, this._timerUnit);
        }
        this._ch3Mode = v >> CTRL_CH3_MODE_SHIFT;
        this._fm.setChannel3Separate(this._ch3Mode !== CH3_MODE_NORMAL);
    }

    /** Prescaler changed: running timers take the new period now. */
    _setTimerUnit(unit) {
        if (unit === this._timerUnit) return;
        this._timerUnit = unit;
        for (const t of [this._timerA, this._timerB]) {
            if (t.load) t.length = t.periodFor(unit);
        }
    }

    // =========================================================================
    // Step -- called from emulation loop
    // =========================================================================

    /**
     * @param {number} ticks     - master clock periods elapsed
     * @param {number} cpuCycles - main CPU cycles in the same span; the timers
     *                             count these outside FM77AV mode
     */
    step(ticks, cpuCycles = ticks) {
        this._advanceTimers(this._isAV ? ticks : cpuCycles);

        if (!this._audioCtx) return;

        // Count the samples due; they are made later in one call.
        this._fmAccum += ticks;
        const cps = this._cyclesPerSample;
        while (this._fmAccum >= cps) {
            this._fmAccum -= cps;
            this._pendingSamples++;
        }

        // Batch flush — see psg.js for the same pattern.
        if (this._workletNode) {
            const FLUSH_SIZE = 1024;
            if (this._sampleLen + this._pendingSamples < FLUSH_SIZE) return;
            this.renderPendingSamples();
            while (this._sampleLen >= FLUSH_SIZE) {
                const chunk = this._sampleBuf.slice(0, FLUSH_SIZE);
                this._workletNode.port.postMessage(
                    { type: 'samples', data: chunk },
                    [chunk.buffer],
                );
                this._sampleBuf.copyWithin(0, FLUSH_SIZE, this._sampleLen);
                this._sampleLen -= FLUSH_SIZE;
            }
        }
    }

    /**
     * Make the samples step() has counted, in order, and add them to the
     * sample buffer. The machine calls this at the end of each run; callers
     * that read the buffer directly call it first.
     */
    renderPendingSamples() {
        if (this._pendingSamples > 0) this._renderCounted();
        // The FM runs on to the present, between two output samples.
        if (this._fmAccum > 0) this._fmOutput.catchUp(this._samplePart());
    }

    /** How far the present is past the last output sample, in output samples (0-1). */
    _samplePart() {
        return this._fmAccum > 0 ? this._fmAccum / this._cyclesPerSample : 0;
    }

    _renderCounted() {
        let left = this._pendingSamples;
        this._pendingSamples = 0;
        let len = this._sampleLen;
        let buf = this._sampleBuf;
        if (len + left > buf.length) {
            let size = buf.length * 2;
            while (len + left > size) size *= 2;
            const grown = new Float32Array(size);
            grown.set(buf);
            this._sampleBuf = buf = grown;
        }
        const tmp = this._renderTmp;
        while (left > 0) {
            const n = left < tmp.length ? left : tmp.length;
            tmp.fill(0, 0, n);
            this._renderSamples(tmp, n);
            for (let i = 0; i < n; i++) buf[len++] = tmp[i] / 32768.0;
            left -= n;
        }
        this._sampleLen = len;
    }

    // =========================================================================
    // Output volume (audio output is attached by the host, see psg.js)
    // =========================================================================

    setGain(v) {
        this._volume = Math.max(0, Math.min(1, v));
        if (this._gainNode) {
            this._gainNode.gain.value = this._volume;
        }
    }
}
