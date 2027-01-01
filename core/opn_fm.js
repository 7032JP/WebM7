/*!
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * The FM part of the YM2203 (OPN), ported to JavaScript from ymfm
 * (https://github.com/aaronsgiles/ymfm).
 * Changes by 7032 / Naomitsu Tsugiiwa, 2027, under the same license:
 * LICENSE-ymfm.md has the list.
 *
 * BSD 3-Clause License
 *
 * Copyright (c) 2021, Aaron Giles
 * All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the documentation
 *    and/or other materials provided with the distribution.
 *
 * 3. Neither the name of the copyright holder nor the names of its
 *    contributors may be used to endorse or promote products derived from
 *    this software without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
// =============================================================================
// Three channels of four operators. sample() makes one sample of the chip,
// at 1/72 of its clock (with the prescaler at its reset setting). The timers,
// the SSG, the prescaler and the conversion to the output rate are in opn.js.
// =============================================================================

// Envelope states
const ATTACK  = 1;
const DECAY   = 2;
const SUSTAIN = 3;
const RELEASE = 4;

const ENV_MAX   = 0x3ff;    // 10-bit attenuation
const ENV_QUIET = 0x380;    // an operator above this is taken as silent
const SSG_TURN  = 0x200;    // an SSG-EG shape turns here
const FULL_ATTACK_RATE = 62;

// The chip looks at its registers again when they change, and after this many
// samples in any case.
const REFRESH_SAMPLES = 4096;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

// Phase (10 bits) -> attenuation of |sin|, 4.8 fixed point
const SINE_ATTENUATION = new Uint16Array(1024);
// Attenuation (5.8 fixed point) -> 13-bit volume
const VOLUME = new Uint16Array(0x2000);

for (let i = 0; i < 1024; i++) {
    const quarter = ((i & 0x100) ? ~i : i) & 0xff;
    SINE_ATTENUATION[i] = Math.round(-256 * Math.log2(Math.sin((quarter + 0.5) * Math.PI / 512)));
}
for (let i = 0; i < 0x2000; i++) {
    const mantissa = Math.round((2 ** (1 - ((i & 0xff) + 1) / 256) - 1) * 1024) | 0x400;
    VOLUME[i] = (mantissa << 2) >> (i >> 8);
}

// Rate (0-63) -> increments of 8 envelope steps, 4 bits each, the first lowest
const ENV_INCREMENTS = new Uint32Array(64);
{
    const SLOW = [0x10101010, 0x10111010, 0x11101110, 0x11111110];
    const FAST = [0x11111111, 0x21112111, 0x21212121, 0x22212221];
    ENV_INCREMENTS.set([0, 0, 0x10101010, 0x10101010, 0x10101010, 0x10101010, 0x11101110, 0x11101110]);
    for (let rate = 8; rate < 48; rate++) ENV_INCREMENTS[rate] = SLOW[rate & 3];
    for (let rate = 48; rate < 60; rate++) ENV_INCREMENTS[rate] = FAST[rate & 3] * (1 << ((rate >> 2) - 12));
    ENV_INCREMENTS.fill(0x88888888, 60);
}

// Detune (0-3), key code -> change of the phase step
const DETUNE = [
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 6, 6, 7, 8, 8, 8, 8],
    [1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 6, 6, 7, 8, 8, 9, 10, 11, 12, 13, 14, 16, 16, 16, 16],
    [2, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 6, 6, 7, 8, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 20, 22, 22, 22, 22],
];

// What an operator can be modulated by: index into FmSynth._sources
const FROM_NONE = 0, FROM_1 = 1, FROM_2 = 2, FROM_3 = 3, FROM_1_2 = 4, FROM_1_3 = 5, FROM_2_3 = 6;

// Algorithm -> modulation of operators 2, 3 and 4, and which of operators 1-3
// are heard (operator 4 always is)
const ALGORITHMS = [
    { mod2: FROM_1,    mod3: FROM_2,    mod4: FROM_3,   out: [0, 0, 0] },
    { mod2: FROM_NONE, mod3: FROM_1_2,  mod4: FROM_3,   out: [0, 0, 0] },
    { mod2: FROM_NONE, mod3: FROM_2,    mod4: FROM_1_3, out: [0, 0, 0] },
    { mod2: FROM_1,    mod3: FROM_NONE, mod4: FROM_2_3, out: [0, 0, 0] },
    { mod2: FROM_1,    mod3: FROM_NONE, mod4: FROM_3,   out: [0, 1, 0] },
    { mod2: FROM_1,    mod3: FROM_1,    mod4: FROM_1,   out: [0, 1, 1] },
    { mod2: FROM_1,    mod3: FROM_NONE, mod4: FROM_NONE, out: [0, 1, 1] },
    { mod2: FROM_NONE, mod3: FROM_NONE, mod4: FROM_NONE, out: [1, 1, 1] },
];

// Operator slot of a register (bits 3-2) -> operator
const SLOT_TO_OPERATOR = [0, 2, 1, 3];

// Operator of channel 3 -> its own F-number register ($A8-$AA); operator 4
// takes the one of the channel
const CH3_FREQUENCY = [1, 2, 0];

function clamp16(v) {
    return v > 32767 ? 32767 : v < -32768 ? -32768 : v;
}

/** What is left of a 16-bit sum in the D/A converter: 10 bits and an exponent. */
function throughDac(v) {
    const magnitude = v ^ (v >> 31);
    const exponent = Math.max(1, 7 - Math.clz32(magnitude << 17));
    return v & ~((1 << (exponent - 1)) - 1);
}

// ---------------------------------------------------------------------------
// One operator
// ---------------------------------------------------------------------------
class Operator {
    constructor() {
        this.regs = new Uint8Array(7);  // $3x-$9x as written
        this.rates = new Uint8Array(5); // by envelope state
        this.reset();
    }

    reset() {
        this.regs.fill(0);
        this.rates.fill(0);
        this.phase = 0;
        this.phaseStep = 0;
        this.attenuation = ENV_MAX;
        this.state = RELEASE;
        this.totalLevel = 0;
        this.sustainLevel = 0;
        this.ssgShape = 0;          // $9x bits 3-0 while bit 3 is set, else 0
        this.ssgDirection = 0;
        this.ssgInverted = 0;

        this.keyTaken = 0;          // as the envelope has taken it
        this.keyRegister = 0;       // $28
        this.keyCsm = 0;            // for one sample after a timer A overflow
        this.keyCut = false;        // $28 took the key off since the last sample
    }

    /** Work out what depends on the registers. `frequency` is block and F-number. */
    decode(frequency) {
        const [detuneMultiple, totalLevel, scaleAttack, decay, sustain, levelRelease, ssg] = this.regs;
        const block = (frequency >> 11) & 7;
        const keyCode = (((frequency >> 10) & 15) << 1) | ((0xfe80 >> ((frequency >> 7) & 15)) & 1);

        let step = (((frequency & 0x7ff) << 1) << block) >> 2;
        const detune = DETUNE[(detuneMultiple >> 4) & 3][keyCode];
        step = (step + ((detuneMultiple & 0x40) ? -detune : detune)) & 0x1ffff;
        this.phaseStep = (step * ((detuneMultiple & 15) * 2 || 1)) >> 1;

        this.totalLevel = (totalLevel & 0x7f) << 3;
        const level = levelRelease >> 4;
        this.sustainLevel = (level | ((level + 1) & 0x10)) << 5;

        const scale = keyCode >> ((scaleAttack >> 6) ^ 3);
        const scaled = (rate) => (rate ? Math.min(rate + scale, 63) : 0);
        this.rates[ATTACK]  = scaled((scaleAttack & 0x1f) * 2);
        this.rates[DECAY]   = scaled((decay & 0x1f) * 2);
        this.rates[SUSTAIN] = scaled((sustain & 0x1f) * 2);
        this.rates[RELEASE] = scaled((levelRelease & 0x0f) * 4 + 2);

        this.ssgShape = (ssg & 8) ? ssg & 15 : 0;
    }

    /** $28 for this operator. */
    setKey(on) {
        if (this.keyRegister && !on) this.keyCut = true;
        this.keyRegister = on;
    }

    /** Take the registers and the key. Returns false once the operator is silent. */
    prepare(frequency) {
        this.decode(frequency);
        const key = this.keyRegister | this.keyCsm;
        // A key taken off and put on again between two samples starts anew.
        if (this.keyCut && this.keyRegister && !this.keyCsm && this.keyTaken) {
            this.keyTaken = 0;
            this._startRelease();
        }
        this.keyCut = false;
        this.keyCsm = 0;
        if (key !== this.keyTaken) {
            this.keyTaken = key;
            if (key) this._startAttack(false);
            else this._startRelease();
        }
        return this.state !== RELEASE || this.attenuation < ENV_QUIET;
    }

    _startAttack(again) {
        if (this.state === ATTACK) return;
        this.state = ATTACK;
        if (!again) {
            this.ssgDirection = 0;
            this.phase = 0;
        }
        if (this.rates[ATTACK] >= FULL_ATTACK_RATE) this.attenuation = 0;
    }

    _startRelease() {
        if (this.state >= RELEASE) return;
        this.state = RELEASE;
        // The release goes on from the level heard last.
        if (this.ssgShape && (this.ssgDirection ^ ((this.ssgShape >> 2) & 1))) {
            this.attenuation = (SSG_TURN - this.attenuation) & ENV_MAX;
        }
        this.ssgDirection = 0;
    }

    /** One sample: SSG-EG, then the envelope on every third one, then the phase. */
    clock(envelopeClock) {
        if (this.ssgShape) this._clockShape();
        else this.ssgDirection = 0;
        if ((envelopeClock & 3) === 0) this._clockEnvelope(envelopeClock >>> 2);
        this.phase = (this.phase + this.phaseStep) >>> 0;
        this.ssgInverted = this.ssgShape && this.keyTaken
            ? this.ssgDirection ^ ((this.ssgShape >> 2) & 1) : 0;
    }

    /** SSG-EG at the end of a run: bit 0 holds, bit 1 alternates, bit 2 inverts. */
    _clockShape() {
        if (!(this.attenuation & SSG_TURN)) return;
        const hold = this.ssgShape & 1;
        const alternate = (this.ssgShape >> 1) & 1;
        const invert = (this.ssgShape >> 2) & 1;

        if (alternate) this.ssgDirection = hold ? 1 : this.ssgDirection ^ 1;
        if (hold) {
            if (this.state !== ATTACK && alternate === invert) this.attenuation = ENV_MAX;
        } else {
            if (this.state === DECAY || this.state === SUSTAIN) this._startAttack(true);
            if (!alternate) this.phase = 0;
        }
        if (this.state === RELEASE) this.attenuation = ENV_MAX;
    }

    _clockEnvelope(counter) {
        if (this.state === ATTACK && this.attenuation === 0) this.state = DECAY;
        if (this.state === DECAY && this.attenuation >= this.sustainLevel) this.state = SUSTAIN;

        // The counter as 5.11 fixed point: a step is due when the fraction is 0.
        const rate = this.rates[this.state];
        const shift = rate >> 2;
        const scaled = (counter << shift) >>> 0;
        if (scaled & 0x7ff) return;
        const position = (scaled >>> Math.max(shift, 11)) & 7;
        const increment = (ENV_INCREMENTS[rate] >>> (4 * position)) & 15;

        if (this.state === ATTACK) {
            if (rate < FULL_ATTACK_RATE) this.attenuation += (~this.attenuation * increment) >> 4;
            return;
        }
        if (!this.ssgShape) this.attenuation += increment;
        else if (this.attenuation < SSG_TURN) this.attenuation += 4 * increment;
        if (this.attenuation > ENV_MAX) this.attenuation = ENV_MAX;
    }

    /** Envelope, SSG-EG and total level together. */
    outputAttenuation() {
        const level = this.ssgInverted ? (SSG_TURN - this.attenuation) & ENV_MAX : this.attenuation;
        return Math.min(level + this.totalLevel, ENV_MAX);
    }

    /** 14-bit output with `modulation` added to the phase. */
    output(modulation) {
        if (this.attenuation > ENV_QUIET) return 0;
        const phase = ((this.phase >>> 10) + modulation) & 0x3ff;
        const volume = VOLUME[SINE_ATTENUATION[phase] + (this.outputAttenuation() << 2)];
        return (phase & 0x200) ? -volume : volume;
    }
}

// ---------------------------------------------------------------------------
// One channel
// ---------------------------------------------------------------------------
class Channel {
    constructor() {
        this.operators = [new Operator(), new Operator(), new Operator(), new Operator()];
        this.reset();
    }

    reset() {
        for (const op of this.operators) op.reset();
        this.frequency = 0;         // block and F-number
        this.feedback = 0;
        this.algorithm = ALGORITHMS[0];
        this.active = false;
        // Operator 1: the output before the last, the last and the newest
        this.feedback0 = 0;
        this.feedback1 = 0;
        this.feedbackNext = 0;
    }

    clock(envelopeClock) {
        this.feedback0 = this.feedback1;
        this.feedback1 = this.feedbackNext;
        const op = this.operators;
        op[0].clock(envelopeClock);
        op[1].clock(envelopeClock);
        op[2].clock(envelopeClock);
        op[3].clock(envelopeClock);
    }

    output(sources) {
        const { mod2, mod3, mod4, out } = this.algorithm;
        const op = this.operators;
        const self = this.feedback ? (this.feedback0 + this.feedback1) >> (10 - this.feedback) : 0;
        const out1 = this.feedbackNext = op[0].output(self);
        sources[FROM_1] = out1;
        const out2 = op[1].output(sources[mod2] >> 1);
        sources[FROM_2] = out2;
        sources[FROM_1_2] = out1 + out2;
        const out3 = op[2].output(sources[mod3] >> 1);
        sources[FROM_3] = out3;
        sources[FROM_1_3] = out1 + out3;
        sources[FROM_2_3] = out2 + out3;
        let sum = op[3].output(sources[mod4] >> 1);
        if (out[0]) sum += out1;
        if (out[1]) sum += out2;
        if (out[2]) sum += out3;
        return clamp16(sum);
    }
}

// ---------------------------------------------------------------------------
// The three channels and their registers
// ---------------------------------------------------------------------------
export class FmSynth {
    constructor() {
        this._channels = [new Channel(), new Channel(), new Channel()];
        this._sources = new Int32Array(7);
        this.reset();
    }

    reset() {
        for (const channel of this._channels) channel.reset();
        this._frequencyLatch = [0, 0];      // $A4-$A6, $AC-$AE
        this._ch3Frequencies = [0, 0, 0];   // $A8-$AA with $AC-$AE
        this._ch3Separate = false;
        this._envelopeClock = 0;            // bits 1-0 count 0, 1, 2
        this._changed = true;
        this._sinceRefresh = 0;
    }

    /** Operators of channel 3 with their own F-numbers ($27 bits 7-6 not 0). */
    setChannel3Separate(on) {
        this._ch3Separate = on;
        this._changed = true;
    }

    /** CSM: key channel 3 on for one sample. */
    pulseChannel3() {
        for (const op of this._channels[2].operators) op.keyCsm = 1;
        this._changed = true;
    }

    /** $28 (key on and off) and $30-$B2. */
    write(reg, value) {
        this._changed = true;
        if (reg === 0x28) {
            const channel = this._channels[value & 3];
            if (channel) channel.operators.forEach((op, i) => op.setKey((value >> (4 + i)) & 1));
            return;
        }
        const index = reg & 3;
        if (index === 3 || reg < 0x30) return;
        const channel = this._channels[index];
        if (reg < 0xa0) {
            channel.operators[SLOT_TO_OPERATOR[(reg >> 2) & 3]].regs[(reg >> 4) - 3] = value;
        } else if (reg < 0xb0) {
            // The high byte waits for the low one.
            const separate = (reg >> 3) & 1;
            if (reg & 4) this._frequencyLatch[separate] = value & 0x3f;
            else if (separate) this._ch3Frequencies[index] = (this._frequencyLatch[1] << 8) | value;
            else channel.frequency = (this._frequencyLatch[0] << 8) | value;
        } else if (reg < 0xb3) {
            channel.feedback = (value >> 3) & 7;
            channel.algorithm = ALGORITHMS[value & 7];
        }
    }

    _refresh() {
        let again = false;
        for (let i = 0; i < 3; i++) {
            const channel = this._channels[i];
            channel.active = false;
            for (let k = 0; k < 4; k++) {
                const op = channel.operators[k];
                // A CSM key goes off with the next sample.
                if (op.keyCsm) again = true;
                const frequency = i === 2 && k < 3 && this._ch3Separate
                    ? this._ch3Frequencies[CH3_FREQUENCY[k]] : channel.frequency;
                if (op.prepare(frequency)) channel.active = true;
            }
        }
        this._changed = again;
        this._sinceRefresh = 0;
    }

    /** One sample of the chip, 16 bits. */
    sample() {
        if (this._changed || this._sinceRefresh++ >= REFRESH_SAMPLES) this._refresh();
        let clock = (this._envelopeClock + 1) >>> 0;
        if ((clock & 3) === 3) clock = (clock + 1) >>> 0;
        this._envelopeClock = clock;

        let sum = 0;
        for (let i = 0; i < 3; i++) {
            const channel = this._channels[i];
            channel.clock(clock);
            if (channel.active) sum += channel.output(this._sources);
        }
        return throughDac(clamp16(sum));
    }

    /**
     * Level of a channel (0-2) as 0.0-1.0, from the envelopes of the operators
     * that are heard. For a display; changes nothing.
     */
    channelLevel(index) {
        const channel = this._channels[index];
        let level = 0;
        for (let k = 0; k < 4; k++) {
            const op = channel.operators[k];
            if ((k < 3 && !channel.algorithm.out[k]) || op.attenuation > ENV_QUIET) continue;
            const attenuation = op.outputAttenuation();
            if (attenuation < ENV_MAX) level += 2 ** (-attenuation / 64);
        }
        return Math.min(level, 1);
    }
}
