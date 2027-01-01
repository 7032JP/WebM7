// SPDX-License-Identifier: MIT
// Copyright (c) 2026 7032 / Naomitsu Tsugiiwa
/**
 * FM-7 CMT (Cassette Magnetic Tape) Controller
 *
 * Supports T77 tape images: a header (see T77_HEADER) followed by 2-byte
 * pulse widths. The loader detects the byte order automatically.
 *
 * FM-7 cassette I/O (main CPU): motor control and read-data level.
 */

const T77_HEADER = "XM7 TAPE IMAGE 0";
const T77_HEADER_SIZE = 16;

// The tape advances in master clock periods (8 MHz, see scheduler.js);
// `_scale` is the number of those per pulse-width unit.
const TAPE_TICK_HZ = 8000000;
// Width unit used when recording to T77: 9 us.
const T77_SAVE_SCALE = 72;
// Target length of the short pulse for loaded images: 252 us. Images are
// scaled so that their most common short pulse takes this long, which keeps tapes
// readable whatever width unit the image was made with.
const SHORT_PULSE_TICKS = 252 * (TAPE_TICK_HZ / 1000000);
// Share of the pulses that shows a pulse length is really in use.
const LENGTH_SEEN_SHARE = 0.005;
// The short and long pulses (within this ratio of their lengths) take at least
// this share of the tape's time; less means the most common short widths are
// noise rather than the carrier.
const CARRIER_NEAR = 0.15;
const CARRIER_TIME_SHARE = 0.4;
// Share of the pulses each of the two lengths needs to count as the carrier.
const CARRIER_COUNT_SHARE = 0.03;
// A half-cycle under this length (s) is not one of the two standard lengths;
// this share of such pulses marks a tape that goes on in a faster format.
// A stretch of the tape where under this share of the half-cycles are longer
// than twice that length is in the faster format.
const FASTER_PULSE_S = 166e-6;
const FASTER_PULSE_SHARE = 0.05;
// The faster parts play at the speed of a T77 image: 26 width units of 9 us
// take the short pulse time (see SHORT_PULSE_TICKS).
const FASTER_TAPE_STRETCH = SHORT_PULSE_TICKS / (26 * T77_SAVE_SCALE);
const T77_MAX_WIDTH = 0x7FFF; // 15-bit width field
// Serial frame of one tape byte, sent LSB first: start bit (0), the 8 data
// bits from bit 0, two stop bits (1).
const FRAME_BITS       = 11;
const FRAME_STOP_BITS  = 0x3 << 9;
// Master clock periods per width unit of the demod output: its short pulse
// (CMT._TICK_SHORT units) takes the short pulse time.
const DEMOD_SCALE = SHORT_PULSE_TICKS / 23;

export class CMT {
    constructor() {
        /** @type {Uint16Array|null} */
        this._pulses = null;
        this._pos = 0;
        this._cycleCount = 0;
        this._level = 0;
        this._motor = false;
        this._loaded = false;
        this._eot = false;
        this._scale = 10;

        // Statistics
        this._pulsesConsumed = 0;
        this._transitions = 0;
        this._readBitCalls = 0;
        this._validPulseCount = 0;
        this._lastDiagPulse = 0;

        // --- Write capture (recording) ---
        // Write-signal transitions are captured into a T77-style pulse list
        // while the motor is ON. Always armed; cleared by clearRecording()
        // (eject() keeps the buffer).
        this._recording = true;
        this._recPulses = [];   // captured pulses (uint16: bit15 polarity + width)
        this._recCycles = 0;    // ticks elapsed at the current write level
        this._recLevel = 0;     // current cassette write-data level (0/1)
        this._recDataEvents = 0; // write-data transitions seen (real SAVE output);
                                 // 0 means the buffer holds silence only (e.g.
                                 // motor idling or LOAD), not a real recording
    }

    /**
     * Load a T77 tape image with auto byte-order detection.
     */
    mountT77(buffer) {
        this._pulses = null;
        this._loaded = false;
        this._eot = false;
        this._pos = 0;
        this._cycleCount = 0;
        this._level = 0;

        if (buffer.byteLength < T77_HEADER_SIZE + 2) {
            console.error('[CMT] T77 file too small');
            return false;
        }

        const headerBytes = new Uint8Array(buffer, 0, T77_HEADER_SIZE);
        let header = '';
        for (let i = 0; i < T77_HEADER.length; i++) {
            header += String.fromCharCode(headerBytes[i]);
        }
        if (header !== T77_HEADER) {
            console.error('[CMT] Invalid T77 header:', header);
            return false;
        }

        // Locate the pulse stream. The standard layout starts it right after
        // the 16-byte magic (even file length). A 17-byte header
        // (magic + one null terminator) makes the total length odd — step
        // past the terminator so the stream stays 2-byte aligned.
        const allBytes = new Uint8Array(buffer);
        let dataOffset = T77_HEADER_SIZE;
        if ((buffer.byteLength & 1) !== 0) dataOffset++;
        // Skip leading 0x0000 gap records in whole 2-byte units so a real
        // pulse is never split.
        while (dataOffset + 2 <= buffer.byteLength &&
               allBytes[dataOffset] === 0x00 && allBytes[dataOffset + 1] === 0x00) {
            dataOffset += 2;
        }
        console.log(`[CMT] T77 header read`);

        const dataSize = buffer.byteLength - dataOffset;
        const numPulses = (dataSize / 2) | 0;
        const view = new DataView(buffer, dataOffset);

        // Auto-detect byte order: try both BE and LE, pick the one
        // that gives more plausible pulse widths.
        const littleEndian = this._detectByteOrder(view, numPulses);

        // 0x0000 is a gap record; the stream ends at the end of the file.
        this._pulses = new Uint16Array(numPulses);
        let validCount = numPulses;
        for (let i = 0; i < numPulses; i++) {
            this._pulses[i] = view.getUint16(i * 2, littleEndian);
        }

        this._loaded = true;
        this._validPulseCount = validCount;

        // Auto-detect scale from the data
        this._scale = this._detectScale(validCount);

        if (validCount > 0) {
            this._level = (this._pulses[0] & 0x8000) ? 1 : 0;
        }

        this._logPulseDump(validCount, littleEndian);
        return true;
    }

    /**
     * Detect byte order by checking which gives values in expected range.
     * T77 data pulses should have widths around 20-60 (for 1200/2400Hz).
     */
    _detectByteOrder(view, numPulses) {
        let beInRange = 0, leInRange = 0;
        const sampleCount = Math.min(numPulses, 10000);
        // Sample up to 10000 pulses, starting at most 30% into the file
        const start = Math.min(Math.floor(numPulses * 0.3), Math.max(0, numPulses - sampleCount));
        for (let i = start; i < start + sampleCount && i < numPulses; i++) {
            const be = view.getUint16(i * 2, false) & 0x7FFF;
            const le = view.getUint16(i * 2, true) & 0x7FFF;
            if (be >= 5 && be <= 200) beInRange++;
            if (le >= 5 && le <= 200) leInRange++;
        }
        const isLE = leInRange > beInRange;
        console.log(`[CMT] T77 format detected`);
        return isLE;
    }

    /**
     * Detect the scale factor (ticks per width unit) from the
     * short-pulse cluster of the width distribution.
     */
    _detectScale(validCount) {
        if (validCount < 100) return T77_SAVE_SCALE;

        // Collect widths, skip zeros (gaps), very large (silence) and very small (noise)
        const widths = [];
        for (let i = 0; i < validCount; i++) {
            const w = this._pulses[i] & 0x7FFF;
            if (w >= 5 && w < 200) widths.push(w);
        }
        if (widths.length < 100) return T77_SAVE_SCALE;

        // Estimate the playback scale from the pulse width distribution.
        const hist = new Array(200).fill(0);
        for (const w of widths) hist[w]++;
        const peaks = [];
        const minPeak = Math.max(20, widths.length * 0.02);
        for (let w = 5; w < 200; w++) {
            if (hist[w] < minPeak) continue;
            const left  = (hist[w-1] || 0) + (hist[w-2] || 0) + (hist[w-3] || 0);
            const right = (hist[w+1] || 0) + (hist[w+2] || 0) + (hist[w+3] || 0);
            if (hist[w] >= left / 3 && hist[w] >= right / 3) peaks.push({ w, n: hist[w] });
        }
        // Merge close peaks (within 3 width units).
        peaks.sort((a, b) => a.w - b.w);
        const merged = [];
        for (const p of peaks) {
            if (merged.length && p.w - merged[merged.length-1].w <= 3) {
                if (p.n > merged[merged.length-1].n) merged[merged.length-1] = p;
            } else merged.push(p);
        }
        // Pick the two most populous peaks, then take the smaller-w one as short.
        merged.sort((a, b) => b.n - a.n);
        let shortCluster;
        if (merged.length >= 2) {
            const top2 = merged.slice(0, 2).sort((a, b) => a.w - b.w);
            shortCluster = top2[0].w;
        } else if (merged.length === 1) {
            shortCluster = merged[0].w;
        } else {
            // Fallback: percentile
            widths.sort((a, b) => a - b);
            shortCluster = widths[Math.floor(widths.length * 0.10)];
        }
        // Many short noise pulses can outnumber the carrier. The carrier's
        // short and long pulses (about 1 : 2) hold most of the time, so when
        // the chosen pair does not, take the pair that holds the most time.
        let time = 0;
        for (const w of widths) time += w;
        const near = (w) => {
            let n = 0, t = 0;
            for (let x = Math.ceil(w * (1 - CARRIER_NEAR)); x <= Math.floor(w * (1 + CARRIER_NEAR)); x++) {
                n += hist[x] || 0; t += (hist[x] || 0) * x;
            }
            return { n, t };
        };
        const pairTime = (w) => near(w).t + near(w * 2).t;
        if (pairTime(shortCluster) < time * CARRIER_TIME_SHARE) {
            const isPeak = (w) => {
                if (!hist[w]) return false;
                for (let d = -3; d <= 3; d++) if ((hist[w + d] || 0) > hist[w]) return false;
                return true;
            };
            let best = 0, bestTime = 0;
            for (let w = 5; w < 100; w++) {
                if (!isPeak(w)) continue;
                const s = near(w), l = near(w * 2);
                if (s.n < widths.length * CARRIER_COUNT_SHARE || l.n < widths.length * CARRIER_COUNT_SHARE) continue;
                if (s.t + l.t > bestTime) { bestTime = s.t + l.t; best = w; }
            }
            if (best) shortCluster = best;
        }
        // A tape can go on in a faster format of its own: then the standard
        // short pulse is the middle of three lengths at about 1 : 2 : 4. Such
        // a tape can be mostly the faster part, so the longest length counts
        // from a smaller share than a peak does.
        const seenNear = (w) => {
            let n = 0;
            for (let d = -3; d <= 3; d++) n += hist[w + d] || 0;
            return n >= widths.length * LENGTH_SEEN_SHARE;
        };
        if (seenNear(shortCluster * 2) && seenNear(shortCluster * 4)) shortCluster *= 2;
        const scale = SHORT_PULSE_TICKS / shortCluster;
        widths.sort((a, b) => a - b);
        const longCluster = (widths[Math.floor(widths.length * 0.60)] +
                             widths[Math.floor(widths.length * 0.80)]) / 2;

        console.log(`[CMT] Tape timing detected`);
        return scale;
    }

    _logPulseDump(validCount, isLE) {
        const lines = [];
        const dumpCount = Math.min(20, validCount);
        for (let i = 0; i < dumpCount; i++) {
            const raw = this._pulses[i];
            const pol = (raw & 0x8000) ? 'H' : 'L';
            const w = raw & 0x7FFF;
            lines.push(`  [${i}] ${pol} w=${w} (${(w * this._scale)|0}t)`);
        }
        // Sample from data section
        const mid = Math.min(validCount - 1, Math.floor(validCount * 0.3));
        if (mid > 100) {
            lines.push(`  --- sample at pos ${mid}: ---`);
            for (let i = mid; i < Math.min(mid + 10, validCount); i++) {
                const raw = this._pulses[i];
                const pol = (raw & 0x8000) ? 'H' : 'L';
                const w = raw & 0x7FFF;
                lines.push(`  [${i}] ${pol} w=${w} (${(w * this._scale)|0}t)`);
            }
        }
        // One-line summary; the per-pulse dump is optional.
        const summary = `[CMT] T77 loaded`;
        console.log(this._dbgPulseDump ? `${summary}\n${lines.join('\n')}` : summary);
    }

    /**
     * Advance the tape by master clock ticks (8 MHz, see scheduler.js).
     * The scale factor converts T77 pulse widths to ticks.
     * Speed is controlled by the simulator running more cycles per frame.
     */
    step(cycles) {
        // Accumulate elapsed cycles at the current write level for recording,
        // independent of whether a tape is loaded (SAVE has no loaded tape).
        if (this._recording && this._motor) {
            this._recCycles += cycles;
        }

        if (!this._motor || !this._loaded || this._eot) return;

        this._cycleCount += cycles;

        while (this._pulses && this._pos < this._pulses.length) {
            const raw = this._pulses[this._pos];
            const width = (raw & 0x7FFF) * this._scale;

            // Width 0 = gap/silence marker in T77, skip instantly
            if (width < 1) {
                this._pulsesConsumed++;
                this._pos++;
                continue;
            }

            if (this._cycleCount >= width) {
                this._cycleCount -= width;
                this._pulsesConsumed++;
                this._pos++;
                if (this._pos < this._pulses.length) {
                    const newLevel = (this._pulses[this._pos] & 0x8000) ? 1 : 0;
                    if (newLevel !== this._level) this._transitions++;
                    this._level = newLevel;
                }
            } else {
                break;
            }
        }

        if (this._pulses && this._pos >= this._pulses.length) {
            this._eot = true;
            console.log(`[CMT] End of tape`);
        }

        if (this._pulsesConsumed % 100000 === 0 && this._pulsesConsumed > 0 &&
            this._pulsesConsumed !== this._lastDiagPulse) {
            this._lastDiagPulse = this._pulsesConsumed;
            console.log(`[CMT] progress: ${this._pos}/${this._validPulseCount}`);
        }
    }

    readDataBit() {
        if (!this._loaded || !this._motor) return 0x80;
        this._readBitCalls++;
        return this._level ? 0x80 : 0x00;
    }

    setControl(value) {
        const newMotor = (value & 0x02) !== 0;
        const recordLevel = (value & 0x01);   // cassette WRITE data (recording)

        if (newMotor && !this._motor) {
            console.log(`[CMT] Motor ON`);
            if (this._loaded && this._pulses && this._pos < this._pulses.length) {
                this._level = (this._pulses[this._pos] & 0x8000) ? 1 : 0;
            }
            if (this._recording) {
                // Start a fresh timing window at the current write level.
                this._recCycles = 0;
                this._recLevel = recordLevel;
            }
        } else if (!newMotor && this._motor) {
            console.log(`[CMT] Motor OFF`);
            // Flush the pending pulse at motor stop.
            if (this._recording) this._emitRecPulse(this._recLevel, this._recCycles);
            this._recCycles = 0;
        } else if (newMotor && this._recording && recordLevel !== this._recLevel) {
            // Write-data transition while recording: emit the pulse just held.
            this._recDataEvents++;
            this._emitRecPulse(this._recLevel, this._recCycles);
            this._recCycles = 0;
            this._recLevel = recordLevel;
        }

        this._motor = newMotor;
    }

    /**
     * Append a captured pulse (level held for `cycles` ticks) to the
     * recording buffer, splitting widths that exceed the 15-bit field.
     */
    _emitRecPulse(level, cycles) {
        let w = Math.round(cycles / T77_SAVE_SCALE);
        if (w < 1) return;                    // drop widths that round to zero
        const polarity = level ? 0x8000 : 0;
        while (w > T77_MAX_WIDTH) {
            this._recPulses.push(polarity | T77_MAX_WIDTH);
            w -= T77_MAX_WIDTH;
        }
        this._recPulses.push(polarity | w);
    }

    /** Clear the write-capture buffer and re-arm recording. */
    clearRecording() {
        this._recPulses = [];
        this._recCycles = 0;
        this._recLevel = 0;
        this._recDataEvents = 0;
        this._recording = true;
    }

    /**
     * @returns {number} approximate number of captured write pulses (incl. pending).
     * Reports 0 while no actual write-data transition has been captured:
     * motor-only runs (LOAD, MOTOR idling) accumulate silence, and counting
     * that as a recording would let the UI save a data-less tape file.
     */
    get recordedPulseCount() {
        if (this._recDataEvents === 0) return 0;
        return this._recPulses.length + (this._recCycles > 0 ? 1 : 0);
    }

    /**
     * Snapshot of captured pulses including any in-progress pulse, as a
     * plain array of uint16 (bit15 = polarity, bit14-0 = width).
     */
    _recordingSnapshot() {
        const out = this._recPulses.slice();
        const w = Math.round(this._recCycles / T77_SAVE_SCALE);
        if (w >= 1) {
            const polarity = this._recLevel ? 0x8000 : 0;
            let rem = w;
            while (rem > T77_MAX_WIDTH) { out.push(polarity | T77_MAX_WIDTH); rem -= T77_MAX_WIDTH; }
            out.push(polarity | rem);
        }
        return out;
    }

    get loaded() { return this._loaded; }
    get motor() { return this._motor; }
    get eot() { return this._eot; }
    get position() { return this._pos; }
    get totalPulses() { return this._pulses ? this._pulses.length : 0; }

    get stats() {
        return {
            consumed: this._pulsesConsumed,
            transitions: this._transitions,
            reads: this._readBitCalls,
            pos: this._pos,
            total: this._validPulseCount
        };
    }

    rewind() {
        let stats = '';
        if (this._loaded) {
            stats = `consumed=${this._pulsesConsumed} transitions=${this._transitions} reads=${this._readBitCalls}`;
            console.log(`[CMT] Tape rewound`);
        }
        this._pos = 0;
        this._cycleCount = 0;
        this._eot = false;
        this._pulsesConsumed = 0;
        this._transitions = 0;
        this._readBitCalls = 0;
        this._lastDiagPulse = 0;
        if (this._loaded && this._pulses && this._pulses.length > 0) {
            this._level = (this._pulses[0] & 0x8000) ? 1 : 0;
        } else {
            this._level = 0;
        }
        return stats;
    }

    // ------------------------------------------------------------------
    // Export: captured writes → T77 / WAV
    // ------------------------------------------------------------------

    /**
     * Serialize captured write pulses to a T77 tape image in the standard
     * layout: 16-byte magic header, one leading 0x0000 gap record, then
     * big-endian uint16 pulses.
     * @param {number[]} [pulses] override pulse list (defaults to recording)
     * @returns {ArrayBuffer}
     */
    exportT77(pulses) {
        const arr = pulses || this._recordingSnapshot();
        const buf = new ArrayBuffer(T77_HEADER_SIZE + 2 + arr.length * 2);
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < T77_HEADER.length; i++) {
            bytes[i] = T77_HEADER.charCodeAt(i);
        }
        const view = new DataView(buf, T77_HEADER_SIZE);
        view.setUint16(0, 0x0000, false); // leading gap record
        for (let i = 0; i < arr.length; i++) {
            view.setUint16(2 + i * 2, arr[i] & 0xFFFF, false); // big-endian
        }
        return buf;
    }

    /**
     * Render a pulse list to a mono 8-bit PCM WAV file (square-wave carrier).
     * Used by the .wav export of the recording; the output can be loaded
     * back with mountWave.
     *
     * @param {number} [sampleRate=48000]
     * @param {number[]} [pulses] override pulse list (defaults to recording)
     * @param {number} [scale=T77_SAVE_SCALE] cycles per width unit
     * @returns {ArrayBuffer}
     */
    exportWAV(sampleRate = 48000, pulses, scale = T77_SAVE_SCALE) {
        const arr = pulses || this._recordingSnapshot();
        const cyclesPerSample = TAPE_TICK_HZ / sampleRate;

        // Build the PCM sample stream from pulse run-lengths.
        const samples = [];
        // Square wave in 8-bit unsigned PCM: centre $80, $60 to either side.
        const HI = 0x80 + 0x60, LO = 0x80 - 0x60;
        const pushRun = (v, widthUnits) => {
            const n = Math.max(1, Math.round(widthUnits * scale / cyclesPerSample));
            for (let s = 0; s < n; s++) samples.push(v);
        };
        for (let i = 0; i < arr.length; i++) {
            const raw = arr[i];
            pushRun((raw & 0x8000) ? HI : LO, raw & 0x7FFF);
        }
        // --- Close the final pulse -------------------------------------
        // Demodulation measures full cycles between rising edges, so the
        // stream must end with one final rising edge or the last bit is lost.
        if (arr.length > 0) {
            const last = arr[arr.length - 1];
            if (last & 0x8000) {
                // Ended on a high half-cycle: mirror it low first so the
                // final data cycle keeps its measured period.
                pushRun(LO, last & 0x7FFF);
            }
            pushRun(HI, CMT._TICK_SHORT); // final rising edge
        }
        // Short mid-level silence tail so the signal region ends cleanly.
        {
            const n = Math.round(sampleRate * 0.1);
            for (let s = 0; s < n; s++) samples.push(0x80);
        }

        const dataSize = samples.length;
        const buf = new ArrayBuffer(44 + dataSize);
        const dv = new DataView(buf);
        const ws = (off, str) => { for (let i = 0; i < str.length; i++) dv.setUint8(off + i, str.charCodeAt(i)); };
        ws(0, 'RIFF');
        dv.setUint32(4, 36 + dataSize, true);
        ws(8, 'WAVE');
        ws(12, 'fmt ');
        dv.setUint32(16, 16, true);        // fmt chunk size
        dv.setUint16(20, 1, true);         // PCM
        dv.setUint16(22, 1, true);         // mono
        dv.setUint32(24, sampleRate, true);
        dv.setUint32(28, sampleRate, true); // byte rate (8-bit mono)
        dv.setUint16(32, 1, true);          // block align
        dv.setUint16(34, 8, true);          // bits/sample
        ws(36, 'data');
        dv.setUint32(40, dataSize, true);
        for (let i = 0; i < dataSize; i++) dv.setUint8(44 + i, samples[i]);
        return buf;
    }

    // ------------------------------------------------------------------
    // Import: WAV → playable tape (CAS:)
    // ------------------------------------------------------------------

    /**
     * Load a WAV file as cassette media. Supports PCM 8-bit unsigned and
     * 16-bit signed, mono or multi-channel (channel 0 is used). The audio
     * waveform is converted into the same pulse representation used for
     * T77 playback (two decoders; see the selection below).
     *
     * @returns {boolean}
     */
    mountWave(buffer) {
        this._pulses = null;
        this._loaded = false;
        this._eot = false;
        this._pos = 0;
        this._cycleCount = 0;
        this._level = 0;

        const dv = new DataView(buffer);
        if (buffer.byteLength < 44 ||
            dv.getUint32(0, false) !== 0x52494646 /* 'RIFF' */ ||
            dv.getUint32(8, false) !== 0x57415645 /* 'WAVE' */) {
            console.error('[CMT] Not a RIFF/WAVE file');
            return false;
        }

        // Walk chunks to find 'fmt ' and 'data'.
        let fmtOff = -1, dataOff = -1, dataLen = 0;
        let off = 12;
        while (off + 8 <= buffer.byteLength) {
            const id = dv.getUint32(off, false);
            const sz = dv.getUint32(off + 4, true);
            if (id === 0x666d7420) fmtOff = off + 8;           // 'fmt '
            else if (id === 0x64617461) { dataOff = off + 8; dataLen = sz; } // 'data'
            off += 8 + sz + (sz & 1); // chunks are word-aligned
        }
        if (fmtOff < 0 || dataOff < 0) {
            console.error('[CMT] WAV missing fmt/data chunk');
            return false;
        }

        const audioFormat = dv.getUint16(fmtOff, true);
        const channels    = dv.getUint16(fmtOff + 2, true) || 1;
        const sampleRate  = dv.getUint32(fmtOff + 4, true) || 48000;
        const bits        = dv.getUint16(fmtOff + 14, true) || 8;
        if (audioFormat !== 1) {
            console.error('[CMT] WAV not PCM (format=' + audioFormat + ')');
            return false;
        }
        const bytesPerSample = bits >> 3;
        const frameBytes = bytesPerSample * channels;
        const frames = Math.floor(Math.min(dataLen, buffer.byteLength - dataOff) / frameBytes);

        // Channel-0 sample reader on a common ±128 scale (8/16-bit).
        const readCh0 = (frame) => {
            const p = dataOff + frame * frameBytes;
            if (bits === 8) return dv.getUint8(p) - 128;      // unsigned → signed
            if (bits === 16) return dv.getInt16(p, true) / 256;
            return dv.getInt16(p, true) / 256;
        };

        // First-channel samples on a 16-bit scale, shared by both decoders.
        const smp = new Int16Array(frames);
        for (let f = 0; f < frames; f++) {
            const p = dataOff + f * frameBytes;
            smp[f] = (bits === 8) ? (dv.getUint8(p) - 128) * 256 : dv.getInt16(p, true);
        }

        // Two decoders, picked automatically. Full FSK demodulation produces a
        // clean re-encoded carrier and rescues noisy/uneven recordings; adaptive
        // slicing keeps every region's signal as recorded.
        const dbg = {};
        const slicePulses = this._wavSlice(smp, sampleRate);
        const sliceQ = this._wavPulsesToBytes(slicePulses);
        // A tape with many shorter pulses goes on in a faster format. The demod
        // then rebuilds those stretches at their own lengths (see
        // _wavFasterRegionPulses) and re-encodes the rest as usual.
        const fasterTape = this._wavHasFasterPulses(slicePulses, sampleRate);
        const fasterSpans = fasterTape ? this._wavFasterSpans(slicePulses, sampleRate) : [];
        const demodPulses = this._wavDemodToPulses(smp, sampleRate, dbg, fasterSpans);

        // Such a tape takes the demod. For other tapes both decoders self-verify
        // via block checksums. The checks below run in this order: the demod
        // when neither yields a checksum-OK block; fewest bad blocks; then most
        // OK blocks (ties go to the demod).
        let useDemod;
        if (fasterTape) useDemod = true;
        else if (dbg.okBlocks === 0 && sliceQ.ok === 0) useDemod = true; // pure raw data:
            // prefer the demod, which regenerates a canonical-frequency carrier
            // the BIOS can read even if the tape was recorded at a drifted speed.
        else if (dbg.badBlocks !== sliceQ.bad) useDemod = dbg.badBlocks < sliceQ.bad;
        else useDemod = dbg.okBlocks >= sliceQ.ok;

        let mode;
        if (useDemod) {
            this._pulses = Uint16Array.from(demodPulses);
            // The faster stretches hold lengths of their own, so the scale is
            // that of the re-encoded carrier rather than one read from the widths.
            this._scale = fasterTape ? DEMOD_SCALE : this._detectScale(this._pulses.length);
            this._wavQuality = { mode: 'demod', okBlocks: dbg.okBlocks, badBlocks: dbg.badBlocks };
            mode = `${dbg.okBlocks} blocks OK, ${dbg.badBlocks} BAD`;
        } else {
            this._pulses = Uint16Array.from(slicePulses);
            this._scale = TAPE_TICK_HZ / sampleRate;  // 1 width unit = 1 sample frame
            this._wavQuality = { mode: 'slice', okBlocks: sliceQ.ok, badBlocks: sliceQ.bad };
            mode = `${sliceQ.ok} blocks OK, ${sliceQ.bad} BAD`;
        }
        this._validPulseCount = this._pulses.length;
        this._loaded = this._pulses.length > 0;
        if (this._loaded) this._level = (this._pulses[0] & 0x8000) ? 1 : 0;

        console.log(`[CMT] WAV: ${sampleRate}Hz/${bits}bit/${channels}ch ` +
            `[${mode}]`);
        return this._loaded;
    }

    /**
     * Sample ranges of a sliced pulse list that are in a faster format: runs
     * of pulses where hardly any half-cycle is as long as the standard long
     * one. A run that is mostly pause breaks a range; ranges under half a
     * second are dropped.
     * @param {number[]} pulses  @param {number} rate sample rate (Hz)
     * @returns {number[][]} [start, end] sample frames
     */
    _wavFasterSpans(pulses, rate) {
        const RUN = 256;
        const longW = rate * 2 * FASTER_PULSE_S, gapW = rate * 1.5e-3;
        const spans = [];
        let pos = 0, cur = null;
        for (let i = 0; i < pulses.length; i += RUN) {
            const from = pos, end = Math.min(i + RUN, pulses.length);
            let signal = 0, long = 0;
            for (let j = i; j < end; j++) {
                const w = pulses[j] & 0x7FFF;
                pos += w;
                if (w > gapW) continue;
                signal++;
                if (w > longW) long++;
            }
            const faster = signal >= (end - i) / 2 && long < signal * FASTER_PULSE_SHARE;
            if (faster) { if (cur) cur[1] = pos; else cur = [from, pos]; }
            else if (cur) { spans.push(cur); cur = null; }
        }
        if (cur) spans.push(cur);
        return spans.filter(([s, e]) => e - s >= rate * 0.5);
    }

    /**
     * Rebuild a stretch in a faster format as a clean carrier at its own
     * lengths. Full cycles are measured between edges of one direction (the
     * one whose cycles split most clearly into short and long); each cycle is
     * re-emitted with the average lengths of its two halves for its class, as
     * a loader may time one half only. Within a pause the edge between the
     * halves keeps its place.
     * @returns {number[]} uint16 pulse list (demod width units)
     */
    _wavFasterRegionPulses(smp, start, end, rate) {
        const unit = (TAPE_TICK_HZ / rate) / DEMOD_SCALE * FASTER_TAPE_STRETCH;
        const edges = [[], []];            // [falling, rising]
        for (let i = start + 1; i < end; i++) {
            if (smp[i - 1] <= 0 && smp[i] > 0) edges[1].push(i);
            else if (smp[i - 1] > 0 && smp[i] <= 0) edges[0].push(i);
        }
        let best = null;
        for (const rising of [1, 0]) {
            const pos = edges[rising];
            if (pos.length < 10) continue;
            const hist = new Int32Array(200);
            for (let i = 1; i < pos.length; i++) { const p = pos[i] - pos[i - 1]; if (p < 200) hist[p]++; }
            let p1 = 1;
            for (let p = 1; p < 200; p++) if (hist[p] > hist[p1]) p1 = p;
            let p2 = 1;
            for (let p = 1; p < 200; p++) {
                if (Math.abs(p - p1) < p1 * 0.4) continue;
                if (hist[p] > hist[p2]) p2 = p;
            }
            const sp = Math.min(p1, p2), lp = Math.max(p1, p2);
            const mid = (sp + lp) / 2, band = (lp - sp) / 6;
            let unclear = 0;
            for (let p = Math.ceil(mid - band); p <= mid + band; p++) unclear += hist[p] || 0;
            if (!best || unclear < best.unclear) best = { rising, mid, lp, unclear };
        }
        if (!best) return [];
        const { rising, mid, lp } = best;
        const pos = edges[rising], other = edges[1 - rising];
        const first = rising ? 0x8000 : 0, second = rising ? 0 : 0x8000;
        const pause = lp * 2;
        // The edge inside each cycle (-1 when there is none).
        const inner = new Float64Array(pos.length).fill(-1);
        for (let i = 1, k = 0; i < pos.length; i++) {
            while (k < other.length && other[k] <= pos[i - 1]) k++;
            while (k < other.length && other[k] < pos[i]) inner[i] = other[k++];
        }
        const sum = [[0, 0, 0], [0, 0, 0]];   // per class: first half, second half, count
        for (let i = 1; i < pos.length; i++) {
            const p = pos[i] - pos[i - 1];
            if (p > pause || inner[i] < 0) continue;
            const c = sum[p > mid ? 1 : 0];
            c[0] += inner[i] - pos[i - 1]; c[1] += pos[i] - inner[i]; c[2]++;
        }
        if (!sum[0][2] || !sum[1][2]) return [];
        const half = sum.map(([a, b, n]) => [a / n * unit, b / n * unit]);
        const out = [];
        let carry = 0;
        const put = (pol, w) => {
            const exact = w + carry;
            let units = Math.max(1, Math.round(exact));
            carry = exact - units;
            while (units > T77_MAX_WIDTH) { out.push(pol | T77_MAX_WIDTH); units -= T77_MAX_WIDTH; }
            out.push(pol | units);
        };
        for (let i = 1; i < pos.length; i++) {
            const p = pos[i] - pos[i - 1];
            if (p > pause) {
                const tail = inner[i] >= 0 ? pos[i] - inner[i] : p / 2;
                put(first, (p - tail) * unit); put(second, tail * unit);
                continue;
            }
            const h = half[p > mid ? 1 : 0];
            put(first, h[0]); put(second, h[1]);
        }
        return out;
    }

    /**
     * True if a sliced pulse list holds many pulses shorter than the standard
     * short half-cycle.
     * @param {number[]} pulses  @param {number} rate sample rate (Hz)
     */
    _wavHasFasterPulses(pulses, rate) {
        const limit = rate * FASTER_PULSE_S;
        let faster = 0;
        for (let i = 0; i < pulses.length; i++) if ((pulses[i] & 0x7FFF) < limit) faster++;
        return faster > pulses.length * FASTER_PULSE_SHARE;
    }

    // ------------------------------------------------------------------
    // WAV FSK demodulation → clean re-encoded pulse train
    // ------------------------------------------------------------------

    // Half-cycle widths of the re-encoded carrier (short = bit 0, long = bit 1).
    static get _TICK_SHORT() { return 23; }
    static get _TICK_LONG() { return 46; }

    /**
     * Full pipeline: channel-0 samples (16-bit scale) → clean pulse list.
     * @param {Int16Array} smp
     * @param {number} rate sample rate (Hz)
     * @param {object} dbg out: decode statistics (regions, bytes, block counts)
     * @returns {number[]} uint16 pulse list (bit15 polarity + width)
     */
    _wavDemodToPulses(smp, rate, dbg, fasterSpans = []) {
        const n = smp.length;
        // --- Detect signal regions (carrier vs. silence/dropouts) ---
        const block = Math.max(1, Math.floor(rate / 20));
        const RMS_TH = 500;            // 16-bit-scale noise floor
        const regions = [];
        let inSig = false, rstart = 0;
        for (let s = 0; s < n; s += block) {
            const e = Math.min(s + block, n);
            let sq = 0;
            for (let i = s; i < e; i++) sq += smp[i] * smp[i];
            const rms = Math.sqrt(sq / Math.max(1, e - s));
            if (rms > RMS_TH) { if (!inSig) { rstart = s; inSig = true; } }
            else if (inSig) { regions.push([rstart, s]); inSig = false; }
        }
        if (inSig) regions.push([rstart, n]);
        const mergeGap = Math.floor(rate * 0.1);
        const merged = [];
        for (const r of regions) {
            if (merged.length && r[0] - merged[merged.length - 1][1] < mergeGap) {
                merged[merged.length - 1][1] = r[1];
            } else merged.push([r[0], r[1]]);
        }

        // --- Decode each region in order ---------------------------------
        // Framed regions are re-encoded as a clean carrier; un-framed regions
        // are regenerated in sequence (see _wavRawRegionPulses).
        const threshold = 625e-6 * rate;   // full-cycle 1200↔2400 Hz boundary
        const parts = [];                  // ordered: {bytes} | {raw}
        let totalBytes = 0, totalBlocks = 0, okBlocks = 0, badBlocks = 0;
        // A region is cut where a faster stretch begins or ends; the pieces of
        // one region follow each other without a pause.
        const pieces = [];
        for (const [rs, re] of merged) {
            let at = rs, joined = false;
            for (const [fs, fe] of fasterSpans) {
                if (fe <= at || fs >= re) continue;
                if (fs > at) { pieces.push({ s: at, e: fs, joined }); joined = true; }
                pieces.push({ s: Math.max(fs, at), e: Math.min(fe, re), joined, faster: true });
                joined = true;
                at = Math.min(fe, re);
            }
            if (at < re) pieces.push({ s: at, e: re, joined });
        }
        for (const piece of pieces) {
            const s = piece.s, e = piece.e;
            if (piece.faster) {
                const raw = this._wavFasterRegionPulses(smp, s, e, rate);
                if (raw.length) parts.push({ raw, joined: piece.joined });
                continue;
            }
            let decoded = this._wavDemodRegion(smp, s, e, threshold);
            let v = { ok: 0, bad: 0 };
            if (decoded.length) {
                decoded = this._wavCleanLeaders(decoded);
                v = this._wavVerifyBlocks(decoded);
            }
            if (v.ok > 0) {                                  // framed block region
                totalBytes += decoded.length;
                if (this._wavHasDataBlocks(decoded)) totalBlocks++;
                okBlocks += v.ok; badBlocks += v.bad;
                parts.push({ bytes: decoded, joined: piece.joined });
            } else if (e - s > rate * 0.5) {                 // raw data region
                const raw = this._wavRawRegionPulses(smp, s, e);
                if (raw.length) parts.push({ raw, joined: piece.joined });
            }
        }

        // --- Assemble in sequence ---
        const pulses = [];
        this._wavSilence(1.0, pulses);
        let first = true;
        for (const p of parts) {
            if (!first && !p.joined) this._wavSilence(1.0, pulses);
            first = false;
            if (p.bytes) {
                for (let i = 0; i < p.bytes.length; i++) this._wavEncodeByte(p.bytes[i], pulses);
            } else {
                for (let i = 0; i < p.raw.length; i++) pulses.push(p.raw[i]);
            }
        }
        this._wavSilence(1.0, pulses);

        if (dbg) {
            dbg.regions = merged.length; dbg.bytes = totalBytes;
            dbg.dataBlocks = totalBlocks;
            dbg.okBlocks = okBlocks; dbg.badBlocks = badBlocks;
        }
        return pulses;
    }

    /**
     * Slice decoder: adaptive-threshold level slicing. Tracks the signal
     * centre with a one-pole low-pass (recentres drifting/asymmetric half-
     * cycles) and auto-calibrates the hysteresis band by trying several bands
     * and keeping the one whose blocks validate best.
     * Widths stay in sample-frame units (scale = TAPE_TICK_HZ / sampleRate).
     * @param {Int16Array} smp  @param {number} rate
     * @returns {number[]} uint16 pulse list
     */
    _wavSlice(smp, rate) {
        const n = smp.length;
        const win = Math.max(4, Math.round(rate / 1200));
        const alpha = 1 / win;
        const boundary = rate / 3200;          // 2400↔1200 Hz half-period
        const gapW = rate * 1.5 / 1000;        // >1.5ms = gap

        const STEP = Math.max(1, Math.floor(n / 100000));
        let base = n > 0 ? smp[0] : 0, sumSq = 0, statN = 0;
        for (let f = 0; f < n; f++) {
            base += alpha * (smp[f] - base);
            if ((f % STEP) === 0) { const d = smp[f] - base; sumSq += d * d; statN++; }
        }
        const std = statN ? Math.sqrt(sumSq / statN) : 0;

        const slicePass = (hystVal, out) => {
            let b = n > 0 ? smp[0] : 0;
            let lvl = n > 0 ? ((smp[0] - b) >= 0 ? 1 : 0) : 0;
            let rs = 0, glitches = 0, curSym = -1, runLen = 0;
            const emit = (l, len) => {
                if (out) {
                    let w = len;
                    const pol = l ? 0x8000 : 0;
                    while (w > T77_MAX_WIDTH) { out.push(pol | T77_MAX_WIDTH); w -= T77_MAX_WIDTH; }
                    if (w >= 1) out.push(pol | w);
                }
                if (len > gapW) { if (runLen === 1) glitches++; curSym = -1; runLen = 0; return; }
                const sym = len < boundary ? 0 : 1;
                if (sym === curSym) { runLen++; }
                else { if (runLen === 1) glitches++; curSym = sym; runLen = 1; }
            };
            for (let f = 1; f < n; f++) {
                b += alpha * (smp[f] - b);
                const d = smp[f] - b;
                const nl = (d > hystVal) ? 1 : (d < -hystVal) ? 0 : lvl;
                if (nl !== lvl) { emit(lvl, f - rs); lvl = nl; rs = f; }
            }
            if (n - rs >= 1) emit(lvl, n - rs);
            if (runLen === 1) glitches++;
            return glitches;
        };

        // Auto-calibrate the hysteresis by virtual read: slice at each band,
        // decode the pulses to bytes and keep the band whose blocks validate
        // best (most checksum-OK, bad heavily penalised).
        const HF = [0.18, 0.25, 0.32, 0.35, 0.40, 0.50, 0.62, 0.75, 0.90];
        let best = null, bestScore = -Infinity;
        for (const hf of HF) {
            const out = [];
            slicePass(Math.max(0.5, std * hf), out);
            const q = this._wavPulsesToBytes(out);
            const score = q.ok - 100 * q.bad;
            if (score > bestScore) { bestScore = score; best = out; }
        }
        return best || [];
    }

    /**
     * Regenerate a raw (un-framed) data region as a clean canonical carrier.
     * Such a region has no block checksums to tune against, and may have been
     * recorded at a drifted carrier speed — so passing its widths through
     * verbatim would play at the wrong frequency and the BIOS would misread it.
     * Instead, recover the bit stream from full-cycle periods (threshold from
     * the carrier's own 2:1 short/long ratio) and re-emit each cycle at the
     * canonical short/long width, normalising the timing while preserving the
     * raw bits (no byte framing — the loader reads it directly).
     * @returns {number[]} uint16 pulse list (demod width units)
     */
    _wavRawRegionPulses(smp, start, end) {
        const pos = [];
        for (let i = start + 1; i < end; i++) {
            if (smp[i - 1] <= 0 && smp[i] > 0) pos.push(i);
        }
        if (pos.length < 10) return [];
        const np = pos.length - 1;
        const hist = new Int32Array(80);
        for (let i = 0; i < np; i++) { const p = pos[i + 1] - pos[i]; if (p >= 6 && p < 80) hist[p]++; }
        let p1 = 6; for (let p = 6; p < 80; p++) if (hist[p] > hist[p1]) p1 = p;
        let p2 = 6; for (let p = 6; p < 80; p++) { if (Math.abs(p - p1) < 6) continue; if (hist[p] > hist[p2]) p2 = p; }
        const shortPk = Math.min(p1, p2);
        // Short and long carriers sit at a 2:1 ratio; split at 1.5x the short.
        const threshold = shortPk * 1.5, bigGap = threshold * 2.5;
        const S = CMT._TICK_SHORT, L = CMT._TICK_LONG;
        const out = [];
        for (let i = 0; i < np; i++) {
            const p = pos[i + 1] - pos[i];
            if (p > bigGap) continue;                        // silence inside region
            const w = (p > threshold) ? L : S;
            out.push(0x8000 | w); out.push(w);
        }
        return out;
    }

    /**
     * Demodulate one region: positive-going zero crossings give full-cycle
     * periods (robust to half-cycle asymmetry); classify each as bit 0/1 and
     * frame into bytes (start 0 + 8 data LSB-first + 2 stop 1).
     *
     * The short/long boundary is auto-tuned per region: tape speed drifts
     * (wow/flutter) shift the carrier frequency, so a single fixed threshold
     * mis-slices some recordings. Several thresholds around the nominal value
     * are tried and the one whose framed blocks validate best (most checksum-
     * OK blocks) is kept — a per-region virtual read.
     */
    _wavDemodRegion(smp, start, end, baseThreshold) {
        const pos = [];
        for (let i = start + 1; i < end; i++) {
            if (smp[i - 1] <= 0 && smp[i] > 0) pos.push(i);
        }
        if (pos.length < 3) return [];
        const np = pos.length - 1;
        const periods = new Int32Array(np);
        for (let i = 0; i < np; i++) periods[i] = pos[i + 1] - pos[i];

        const framedAt = (threshold) => {
            const longGap = threshold * 2.5;
            const bits = [];
            for (let i = 0; i < np; i++) {
                const p = periods[i];
                if (p > longGap) continue;                 // silence inside region
                bits.push(p > threshold ? 1 : 0);          // 1200Hz=1, 2400Hz=0
            }
            const out = [];
            let i = 0;
            while (i < bits.length - 10) {
                if (bits[i] === 0) {                        // start bit
                    let v = 0;
                    for (let b = 0; b < 8; b++) v |= bits[i + 1 + b] << b;
                    out.push(v);
                    i += 11;                               // start + 8 + 2 stop
                } else i++;
            }
            return out;
        };

        let best = null, bestOk = -1, bestBad = Infinity;
        for (const f of [0.88, 0.94, 1.0, 1.06, 1.12, 1.18]) {
            const bytes = framedAt(baseThreshold * f);
            const v = this._wavVerifyBlocks(bytes);
            if (v.ok > bestOk || (v.ok === bestOk && v.bad < bestBad)) {
                bestOk = v.ok; bestBad = v.bad; best = bytes;
            }
        }
        return best || [];
    }

    /**
     * Repair bit errors that fall in leader/gap sections (between data blocks)
     * by forcing them back to 0xFF.
     * Blocks begin with the 0x01 0x3C marker, followed by a type byte and a
     * length byte.
     */
    _wavCleanLeaders(decoded) {
        // Each block is its $FF leader followed by the $01 $3C marker. Find
        // the first marker that has leader bytes in front of it, step back
        // to where that leader begins, and drop what was decoded before it.
        let start = 0;
        for (let j = 1; j + 1 < decoded.length; j++) {
            if (decoded[j] !== 0x01 || decoded[j + 1] !== 0x3C || decoded[j - 1] !== 0xFF) continue;
            start = j;
            while (start > 0 && decoded[start - 1] === 0xFF) start--;
            break;
        }
        const d = decoded.slice(start);
        // Map out block byte-ranges.
        const ranges = [];
        let bk = 0;
        while (bk < d.length && d[bk] === 0xFF) bk++;
        while (bk < d.length - 3) {
            if (d[bk] === 0x01 && d[bk + 1] === 0x3C) {
                const bl = bk + 3 < d.length ? d[bk + 3] : 0;
                const be = Math.min(bk + 4 + bl + 1, d.length);
                ranges.push([bk, be]);
                bk = be;
                while (bk < d.length && d[bk] === 0xFF) bk++;
            } else bk++;
        }
        // Non-0xFF bytes outside any block are leader noise → 0xFF.
        for (let j = 0; j < d.length; j++) {
            if (d[j] === 0xFF) continue;
            let inside = false;
            for (let r = 0; r < ranges.length; r++) if (ranges[r][0] <= j && j < ranges[r][1]) { inside = true; break; }
            if (!inside) d[j] = 0xFF;
        }
        return d;
    }

    /**
     * Walk the byte stream and verify the checksum of each complete block
     * of type 0x00 or 0x01. Returns the number of good and bad blocks.
     * @returns {{ok:number, bad:number}}
     */
    // Block layout: gap, $01 $3C, block type, length, data, checksum.
    _wavVerifyBlocks(d) {
        let i = 0, ok = 0, bad = 0;
        while (i < d.length - 4) {
            if (d[i] === 0x01 && d[i + 1] === 0x3C && (d[i + 2] === 0x00 || d[i + 2] === 0x01)) {
                const type = d[i + 2], len = d[i + 3];
                if (i + 4 + len >= d.length) break;
                let sum = type + len;
                for (let k = 0; k < len; k++) sum += d[i + 4 + k];
                if ((sum & 0xFF) === d[i + 4 + len]) ok++; else bad++;
                i += 4 + len + 1;
            } else i++;
        }
        return { ok, bad };
    }

    /**
     * Decode a measured-width pulse list (the slice path's output) back to
     * bytes and score it by block checksums, so the slice can be compared to
     * the demod on the same footing. Pairs half-cycles into full cycles,
     * re-aligning after every gap, and tries both pairing phases.
     * @returns {{ok:number, bad:number}}
     */
    _wavPulsesToBytes(pulses) {
        const hist = new Int32Array(64);
        for (let i = 0; i < pulses.length; i++) { const w = pulses[i] & 0x7FFF; if (w >= 2 && w < 64) hist[w]++; }
        let p1 = 0; for (let w = 2; w < 64; w++) if (hist[w] > hist[p1]) p1 = w;
        let p2 = 0; for (let w = 2; w < 64; w++) { if (Math.abs(w - p1) < 3) continue; if (hist[w] > hist[p2]) p2 = w; }
        if (!hist[p1] || !hist[p2]) return { ok: 0, bad: 0 };
        const S = Math.min(p1, p2), L = Math.max(p1, p2);
        const cycMid = S + L, gapW = L * 3;
        let best = { ok: 0, bad: 0 };
        for (let phase = 0; phase < 2; phase++) {
            const bits = [];
            let i = phase;
            while (i + 1 < pulses.length) {
                const w1 = pulses[i] & 0x7FFF;
                if (w1 > gapW) { i++; continue; }
                const w2 = pulses[i + 1] & 0x7FFF;
                if (w2 > gapW) { i++; continue; }
                bits.push((w1 + w2) > cycMid ? 1 : 0);
                i += 2;
            }
            const out = [];
            let j = 0;
            while (j < bits.length - 10) {
                if (bits[j] === 0) { let v = 0; for (let b = 0; b < 8; b++) v |= bits[j + 1 + b] << b; out.push(v); j += 11; }
                else j++;
            }
            const v = this._wavVerifyBlocks(out);
            if (v.ok > best.ok || (v.ok === best.ok && v.bad < best.bad)) best = v;
        }
        return best;
    }

    /** True if the byte stream contains a data block (marker 0x01 0x3C 0x01). */
    _wavHasDataBlocks(d) {
        let k = 0;
        while (k < d.length && d[k] === 0xFF) k++;
        while (k < d.length - 3) {
            if (d[k] === 0x01 && d[k + 1] === 0x3C) {
                const bt = d[k + 2];
                if (bt === 0x01) return true;             // data block
                if (bt === 0x00) {                         // header block — skip
                    const bl = k + 3 < d.length ? d[k + 3] : 0;
                    k += 4 + bl + 1;
                    while (k < d.length && d[k] === 0xFF) k++;
                } else break;
            } else k++;
        }
        return false;
    }

    /**
     * Encode one byte as an FM-7 serial frame of canonical pulses: the 11
     * frame bits go out from bit 0 up, each as one cycle (high half then
     * low half) of the short width for 0 or the long width for 1.
     */
    _wavEncodeByte(val, pulses) {
        const S = CMT._TICK_SHORT, L = CMT._TICK_LONG;
        let frame = ((val & 0xFF) << 1) | FRAME_STOP_BITS;
        for (let n = 0; n < FRAME_BITS; n++, frame >>= 1) {
            const w = (frame & 1) ? L : S;
            pulses.push(0x8000 | w);
            pulses.push(w);
        }
    }

    /**
     * Append a run of silence (gap) pulses. The length is counted in width
     * units of 9 us, but the demod output plays each unit for DEMOD_SCALE
     * master clock periods (about 11 us), so 1 second here lasts about
     * 1.22 seconds on playback.
     */
    _wavSilence(seconds, pulses) {
        let ticks = Math.floor(seconds / 9e-6);
        while (ticks > T77_MAX_WIDTH) { pulses.push(T77_MAX_WIDTH); ticks -= T77_MAX_WIDTH; }
        if (ticks > 0) pulses.push(ticks & 0x7FFF);
    }

    /** Eject the tape — clears loaded data (recording buffer kept). */
    eject() {
        this._pulses = null;
        this._loaded = false;
        this._eot = false;
        this._pos = 0;
        this._cycleCount = 0;
        this._level = 0;
        this._motor = false;
    }

    reset() {
        this._motor = false;
        this.rewind();
    }
}
