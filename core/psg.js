// SPDX-License-Identifier: MIT
// Copyright (c) 2026 7032 / Naomitsu Tsugiiwa
// =============================================================================
// AY-3-8910 PSG / YM2203 SSG Simulator for FM-7 Web Simulator
//
// Three classes are exported:
//
//   PSGCore — pure synthesis (registers + tone/noise/envelope + mixer).
//             No audio output. Reusable from OPN as the SSG section.
//   OutputCoupling — removes the DC of a synthesis output.
//   PSG     — PSGCore + OutputCoupling + sample output stage (the host attaches the audio
//             device; see audio_output.js in the browser UI), used standalone for the
//             FM-7 built-in PSG at $FD0D/$FD0E.
//
// The FM-7 built-in PSG is driven through its command / data ports
// (address latch, data write, data read, inactive).
//
// Generates tone, noise, and envelope signals.
// =============================================================================

const PSG_CLOCK     = 1228800;       // 1.2288 MHz
const CLOCK_DIV     = 8;             // Internal divider for tone/noise
const SAMPLE_RATE   = 44100;

// D/A output for the amplitude 0-15. One step is 3 dB; 15 is 1.
const VOL = Float64Array.from({ length: 16 }, (_, n) => (n === 0 ? 0 : 2 ** ((n - 15) / 2)));

// D/A output of the SSG in the OPN. The envelope has 32 steps of 1.5 dB; step 0
// is silent. A fixed volume has the 16 values of VOL.
const ENVELOPE_LEVEL_FINE = Float64Array.from({ length: 32 }, (_, n) => (n === 0 ? 0 : 2 ** ((n - 31) / 4)));

// Swing of one channel at the highest level (16-bit value / full scale).
const CHANNEL_SWING = 8676 / 32768;

// Corner of the output coupling (Hz).
const COUPLING_HZ = 3;

/** Output coupling: a first-order high-pass that removes the DC. */
export class OutputCoupling {
    constructor() {
        this._keep = Math.exp(-2 * Math.PI * COUPLING_HZ / SAMPLE_RATE);
        this.reset();
    }

    reset() {
        this._in = 0;
        this._out = 0;
    }

    /** Take one sample, return it with the DC removed. */
    next(x) {
        const y = this._keep * (this._out + x - this._in);
        this._in = x;
        this._out = Math.abs(y) < 1e-9 ? 0 : y;
        return this._out;
    }
}

// =============================================================================
// PSGCore — synthesis only, no audio output
// =============================================================================

export class PSGCore {
    /** @param {boolean} [fine] true: 32 envelope steps (SSG of the OPN), false: 16 (PSG) */
    constructor(fine = false) {
        this._envTop = fine ? 31 : 15;   // Highest envelope step

        // --- Registers (R0-R15) ---
        this.regs = new Uint8Array(16);

        // --- BDIR/BC1 interface ---
        this._latchedReg = 0;
        this._dataBus = 0;

        // --- Tone generators (channels A, B, C) ---
        this._toneElapsed   = new Float64Array(3);
        this._toneOut     = new Uint8Array(3);

        // --- Noise generator ---
        this._noiseElapsed  = 0;
        this._noiseOut    = 0;
        this._lfsr        = 1;           // 17-bit LFSR, must never be 0

        // --- Envelope generator ---
        this._envElapsed    = 0;
        this._envStep     = 0;           // Current step 0-_envTop
        this._envDir      = -1;          // +1 = attack, -1 = decay
        this._envHolding  = false;

        // --- Clock ratios (synthesis-clock == 1.2288 MHz) ---
        this._ticksPerSample    = (PSG_CLOCK / CLOCK_DIV) / SAMPLE_RATE;
        this._tickToPsgRatio    = 0;   // set by setTickRate()
    }

    // =====================================================================
    // Clock setup and reset
    // =====================================================================

    /** Rate of the time units passed to step() (master clock periods). */
    setTickRate(hz) {
        this._tickToPsgRatio = PSG_CLOCK / hz;
    }

    /**
     * Speed of the tone, noise and envelope generators. 1 is a tone of
     * 1.2288 MHz / (16 x period).
     */
    setGeneratorRate(speed) {
        this._ticksPerSample = speed * (PSG_CLOCK / CLOCK_DIV) / SAMPLE_RATE;
    }

    reset() {
        // Reset clears every register; the
        // amplitude registers at 0 keep the output silent.
        this.regs.fill(0);
        this._latchedReg = 0;
        this._dataBus = 0;

        this._toneElapsed.fill(0);
        this._toneOut.fill(0);

        this._noiseElapsed  = 0;
        this._noiseOut    = 0;
        this._lfsr        = 1;

        this._envElapsed   = 0;
        this._envStep    = 0;
        this._envDir     = -1;
        this._envHolding = false;
    }

    // =====================================================================
    // PSG command and data interface
    // =====================================================================

    /** Write to command port ($FD0D). */
    writeCmd(val) {
        switch (val & 0x03) {
            case 0x03:                          // Latch address
                this._latchedReg = this._dataBus & 0x0F;
                break;
            case 0x02:                          // Write data
                this._writeReg(this._latchedReg, this._dataBus);
                break;
            case 0x01:                          // Read data
                if (this._latchedReg <= 0x0F) {
                    this._dataBus = this.regs[this._latchedReg];
                }
                break;
            // 0x00 = inactive — do nothing
        }
    }

    /** Write to data port ($FD0E). */
    writeData(val) { this._dataBus = val & 0xFF; }

    /** Read from data port ($FD0E). */
    readData()     { return this._dataBus; }

    /** Read from command port ($FD0D) — always returns 0xFF. */
    readCmd()      { return 0xFF; }

    // =====================================================================
    // Register write
    // =====================================================================

    /**
     * The registers are the only state a write changes; the generators
     * read their periods from them.  R13 also starts the envelope over.
     */
    _writeReg(reg, val) {
        reg &= 0x0F;
        this.regs[reg] = val;
        if (reg === 13) this._restartEnvelope(val);
    }

    /** Tone period of channel `ch` (R0/R1, R2/R3, R4/R5: 12 bits). */
    _tonePeriod(ch) {
        return ((this.regs[2 * ch + 1] & 0x0F) << 8) | this.regs[2 * ch];
    }

    /** Noise period (R6: 5 bits). */
    _noisePeriod() { return this.regs[6] & 0x1F; }

    /** Envelope period (R11 low, R12 high: 16 bits). */
    _envPeriod() { return this.regs[11] | (this.regs[12] << 8); }

    /** A write to R13 starts the envelope shape over (ATTACK bit = bit 2). */
    _restartEnvelope(shape) {
        const rising = (shape & 0x04) !== 0;
        this._envStep = rising ? 0 : this._envTop;
        this._envDir = rising ? 1 : -1;
        this._envHolding = false;
        this._envElapsed = 0;
    }

    // =====================================================================
    // Synthesis primitives
    // =====================================================================

    _advance(ticks) {
        // --- Tone counters ---
        for (let ch = 0; ch < 3; ch++) {
            const p = this._tonePeriod(ch);
            if (p < 1) { this._toneOut[ch] = 1; continue; }
            this._toneElapsed[ch] += ticks;
            while (this._toneElapsed[ch] >= p) {
                this._toneElapsed[ch] -= p;
                this._toneOut[ch] ^= 1;
            }
        }

        // --- Noise counter (runs at half the tone rate) ---
        const np = (this._noisePeriod() || 1) * 2;
        this._noiseElapsed += ticks;
        while (this._noiseElapsed >= np) {
            this._noiseElapsed -= np;
            // Advance the noise generator.
            const bit = ((this._lfsr ^ (this._lfsr >> 3)) & 1);
            this._lfsr = ((this._lfsr >> 1) | (bit << 16)) & 0x1FFFF;
            if (this._lfsr === 0) this._lfsr = 1;   // Safety
            this._noiseOut = this._lfsr & 1;
        }

        // --- Envelope counter ---
        const ep = this._envPeriod();
        if (!this._envHolding && ep > 0) {
            // One cycle lasts the same for 16 and for 32 steps.
            const envTicks = ticks * (this._envTop + 1) / 32;
            this._envElapsed += envTicks;
            while (this._envElapsed >= ep && !this._envHolding) {
                this._envElapsed -= ep;
                this._envStep += this._envDir;
                if (this._envStep < 0 || this._envStep > this._envTop) {
                    this._envCycle();
                }
            }
        }
    }

    // Handle envelope cycle boundary
    _envCycle() {
        const shape = this.regs[13] & 0x0F;
        const cont  = shape & 0x08;
        const att   = shape & 0x04;
        const alt   = shape & 0x02;
        const hold  = shape & 0x01;

        if (!cont) {
            // One-shot: hold at 0
            this._envStep    = 0;
            this._envHolding = true;
        } else if (hold) {
            // Determine hold level
            if (alt) {
                // Alternate: hold at the opposite end
                this._envStep = att ? 0 : this._envTop;
            } else {
                // Hold at the end reached
                this._envStep = att ? this._envTop : 0;
            }
            this._envHolding = true;
        } else if (alt) {
            // Triangle: reverse direction
            this._envDir = -this._envDir;
            // Clamp to valid range
            this._envStep = (this._envDir > 0) ? 0 : this._envTop;
        } else {
            // Sawtooth: restart
            this._envStep = att ? 0 : this._envTop;
        }
    }

    /** D/A output of channel `ch`, 0 to 1, from the envelope step or the fixed volume. */
    _channelOutput(ch) {
        const vr = this.regs[8 + ch];
        const byEnvelope = (vr & 0x10) !== 0;
        if (!byEnvelope) return VOL[vr & 0x0F];
        return (this._envTop === 15 ? VOL : ENVELOPE_LEVEL_FINE)[this._envStep];
    }

    /** Sum of the three channels. A channel with its gate shut adds 0. */
    _mix() {
        const mixer = this.regs[7];
        let out = 0;

        for (let ch = 0; ch < 3; ch++) {
            // Mixer: per-channel tone and noise gates (active low)
            const toneGate  = ((mixer >> ch)       & 1) ? 1 : this._toneOut[ch];
            const noiseGate = ((mixer >> (ch + 3))  & 1) ? 1 : this._noiseOut;

            if (toneGate & noiseGate) out += this._channelOutput(ch);
        }

        return out * CHANNEL_SWING;
    }

    /**
     * Generate and return one mixed audio sample, a float from 0 to three
     * times CHANNEL_SWING. It still has its DC; the caller passes it through
     * an OutputCoupling. Call once per output-rate sample.
     */
    generateSample() {
        this._advance(this._ticksPerSample);
        return this._mix();
    }

    // =====================================================================
    // Read-only inspection (for a debug view). These never touch chip state
    // and never affect synthesis.
    // =====================================================================

    /**
     * Register file R0-R15. The live array is returned for cheap polling;
     * callers must treat it as read-only.
     */
    getRegisters() {
        return this.regs;
    }

    /**
     * Per-channel output level for A/B/C as 0-15.
     * The fixed volume, or the envelope generator's current step (the upper
     * 4 bits when it has 32 steps). A channel whose tone and noise are both
     * gated off is reported as 0 in this view.
     * @param {number[]} [out] optional 3-element array to fill (avoids garbage)
     */
    getChannelLevels(out = [0, 0, 0]) {
        const mixer = this.regs[7];
        for (let ch = 0; ch < 3; ch++) {
            const gatedOff = ((mixer >> ch) & 1) && ((mixer >> (ch + 3)) & 1);
            const vr = this.regs[8 + ch];
            const level = (vr & 0x10) ? (this._envStep * 16 / (this._envTop + 1)) | 0 : (vr & 0x0F);
            out[ch] = gatedOff ? 0 : level;
        }
        return out;
    }
}

// =============================================================================
// PSG — PSGCore + audio output (standalone FM-7 built-in PSG)
// =============================================================================

export class PSG extends PSGCore {
    constructor() {
        super();

        // --- Audio output ---
        this._audioCtx    = null;
        this._workletNode = null;
        this._gainNode    = null;
        this._volume      = 0.5;          // Default 50%
        // Buffer for generated audio samples.
        this._sampleBuf   = new Float32Array(2048);
        this._sampleLen   = 0;

        this._coupling    = new OutputCoupling();

        // --- Clock accumulator ---
        this._accum       = 0;
    }

    reset() {
        super.reset();
        this._coupling.reset();
        this._accum = 0;
        this._sampleLen = 0;
    }

    /**
     * Advance the PSG by `ticks` master clock periods (see setTickRate) and fill the sample
     * staging buffer.
     * Must be called regularly from the frame loop.
     */
    step(ticks) {
        if (!this._audioCtx) return;

        // Convert master clock periods to PSG internal ticks (1.2288 MHz / 8)
        this._accum += ticks * this._tickToPsgRatio / CLOCK_DIV;
        const tps = this._ticksPerSample;

        let len = this._sampleLen;
        let buf = this._sampleBuf;
        while (this._accum >= tps) {
            this._accum -= tps;
            this._advance(tps);
            if (len >= buf.length) {
                // Grow the staging buffer when it is full
                const grown = new Float32Array(buf.length * 2);
                grown.set(buf);
                this._sampleBuf = buf = grown;
            }
            buf[len++] = this._coupling.next(this._mix());
        }
        this._sampleLen = len;

        // Flush in chunks of FLUSH_SIZE samples to keep the message overhead low.
        if (this._workletNode) {
            const FLUSH_SIZE = 1024;
            while (this._sampleLen >= FLUSH_SIZE) {
                const chunk = this._sampleBuf.slice(0, FLUSH_SIZE);
                this._workletNode.port.postMessage(
                    { type: 'samples', data: chunk },
                    [chunk.buffer],
                );
                // Shift remaining samples down
                this._sampleBuf.copyWithin(0, FLUSH_SIZE, this._sampleLen);
                this._sampleLen -= FLUSH_SIZE;
            }
        }
    }

    // =====================================================================
    // Output volume (the audio output itself is attached by the host: see
    // audio_output.js of the browser UI, which sets _audioCtx / _workletNode /
    // _gainNode. The core only generates samples into _sampleBuf and hands
    // full chunks to _workletNode.port when one is attached.)
    // =====================================================================

    /**
     * Set output volume.
     * @param {number} v - 0.0 (silent) to 1.0 (full)
     */
    setGain(v) {
        this._volume = Math.max(0, Math.min(1, v));
        if (this._gainNode) {
            this._gainNode.gain.value = this._volume;
        }
    }

    /** Get current volume (0.0-1.0). */
    getVolume() { return this._volume; }
}
