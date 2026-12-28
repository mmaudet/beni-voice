import { describe, expect, it } from 'vitest';

import { type BlockLevels, combineLevels, EchoSums, SentAudio } from './echo-alignment.ts';

// What is left of the audio that Beni sends to the robot, in what the robot's microphone hears of
// it: the delay at which the sent audio best matches the microphone, the scale it matches at, and
// the level of what the microphone holds once that delayed, scaled audio is taken out. The
// microphone's audio comes in blocks, each of which leaves its sums behind and nothing of itself.
// Every position is a sample of the microphone's audio, counted on its own axis, where the sent
// audio is laid out from the position that its first sample went at.

/** The sent audio of the worked examples: five samples, laid out from position 2 on. */
function makeSentAudio(): SentAudio {
  const sent = new SentAudio(2);
  // Positions 2 to 6: 0, 10, -10, 0 and 20.
  sent.append([0, 10, -10, 0, 20]);
  return sent;
}

/** A block of 16 samples of the microphone, from position 0 on, which hears nothing. */
function makeSilence(): number[] {
  return Array.from({ length: 16 }, () => 0);
}

/**
 * The microphone of the worked examples: it hears the sent audio 5 samples later, at half its
 * level, so that the 10 of position 3 is a 5 at position 8, the -10 of position 4 a -5 at 9, and
 * the 20 of position 6 a 10 at 11.
 */
function makeEchoingMicrophone(): number[] {
  const microphone = makeSilence();
  microphone[8] = 5;
  microphone[9] = -5;
  microphone[11] = 10;
  return microphone;
}

describe('the echo of the sent audio in the microphone', () => {
  it('is found at the delay and the scale that the microphone hears the sent audio at, and nothing is left once it is taken out', () => {
    const sums = new EchoSums(8);
    sums.addBlock(makeSentAudio(), 0, makeEchoingMicrophone());

    const echo = sums.find();

    // Worked by hand: at a delay of 5, the microphone's 5, -5 and 10 meet the sent 10, -10 and 20,
    // which sum to 5*10 + (-5)(-10) + 10*20 = 300 against the sent audio's own 600 (the squares
    // 100, 100 and 400), a scale of 300/600 = 0.5. The microphone's own energy is 25 + 25 + 100 =
    // 150, which the echo explains whole: 300*300 / (600*150) = 1.
    expect(echo).toMatchObject({ found: true, lag: 5 });
    expect(echo.share).toBeCloseTo(1, 9);
    if (echo.found) {
      expect(echo.scale).toBeCloseTo(0.5, 9);
    }
    const [block] = sums.levelsLeft(echo);
    // The block's 16 samples hold 150 of energy, a level of sqrt(150/16), and none is left.
    expect(block?.micRms).toBeCloseTo(Math.sqrt(150 / 16), 9);
    expect(block?.leftRms).toBeCloseTo(0, 5);
  });

  it('leaves what is not the echo, in the level that is left of the block', () => {
    const microphone = makeEchoingMicrophone();
    // A sample of 3 at position 1, where nothing sent is heard yet: it is left whole.
    microphone[1] = 3;
    const sums = new EchoSums(8);
    sums.addBlock(makeSentAudio(), 0, microphone);

    const echo = sums.find();

    expect(echo).toMatchObject({ found: true, lag: 5 });
    const [block] = sums.levelsLeft(echo);
    // 9 of energy in 16 samples is a level of sqrt(9/16) = 0.75, and the microphone's is 159.
    expect(block?.leftRms).toBeCloseTo(0.75, 5);
    expect(block?.micRms).toBeCloseTo(Math.sqrt(159 / 16), 9);
  });

  it('is found from the blocks together, and each block has its own level left', () => {
    const sent = makeSentAudio();
    // More sent audio, at positions 7 to 10: 0, 0, 30 and -10, which the microphone hears at
    // positions 12 to 15, at half the level: 0, 0, 15 and -5.
    sent.append([0, 0, 30, -10]);
    const first = makeEchoingMicrophone();
    first[14] = 15;
    first[15] = -5;
    // The second block, positions 16 to 31, holds nothing of the sent audio but a sample of 4.
    const second = makeSilence();
    second[3] = 4;
    const sums = new EchoSums(8);
    sums.addBlock(sent, 0, first);
    sums.addBlock(sent, 16, second);

    const echo = sums.find();

    // The first block's sums are 300 + 500 (15*30 + (-5)(-10) of the new samples) = 800 against
    // 600 + 1,000 (the squares of the new samples, 900 and 100) = 1,600: the same scale of 0.5.
    expect(echo).toMatchObject({ found: true, lag: 5 });
    if (echo.found) {
      expect(echo.scale).toBeCloseTo(0.5, 9);
    }
    const [firstLevel, secondLevel] = sums.levelsLeft(echo);
    expect(firstLevel?.leftRms).toBeCloseTo(0, 5);
    // The second block's 16 samples hold only the 4, a level of sqrt(16/16) = 1, which nothing of
    // the echo explains: the sent audio of its delays ended before the block began.
    expect(secondLevel?.micRms).toBeCloseTo(1, 9);
    expect(secondLevel?.leftRms).toBeCloseTo(1, 9);
  });

  it('is found at a delay of 12,345 samples in a block of a second, to the sample, whatever the audio', () => {
    // 16,000 samples of the microphone's audio and a second of delays to look in: the sizes of a
    // real answer. The sent audio is 3,000 samples that no pattern repeats (a chirp), and the
    // microphone hears it 12,345 samples later at a quarter of its level.
    const delay = 12_345;
    const sentSamples = Array.from({ length: 3_000 }, (_, index) =>
      Math.round(1_000 * Math.sin(index * index * 0.0007) + 300 * Math.cos(index * 0.31)),
    );
    const sent = new SentAudio(100);
    sent.append(sentSamples);
    const microphone = Array.from({ length: 16_000 }, () => 0);
    for (const [index, sample] of sentSamples.entries()) {
      microphone[100 + index + delay] = sample / 4;
    }
    const sums = new EchoSums(16_000);
    sums.addBlock(sent, 0, microphone);

    const echo = sums.find();

    expect(echo).toMatchObject({ found: true, lag: delay });
    if (echo.found) {
      expect(echo.scale).toBeCloseTo(0.25, 9);
    }
    // Nothing is left but the rounding of the sums, which are of the order of the audio's energy:
    // under a thousandth, where the microphone's level is about 80, so 100 dB less.
    const [block] = sums.levelsLeft(echo);
    expect(block?.leftRms).toBeLessThan(0.001);
    expect(block?.micRms).toBeGreaterThan(50);
  });

  it('is not found for a sound that came before the audio was sent, which nothing can echo', () => {
    // The microphone hears a 7 at position 1, before the sent audio begins at position 2 + 1. A
    // delay of 0 or more puts no sent sample on it, so there is no echo, and all of it is left.
    const microphone = makeSilence();
    microphone[1] = 7;
    const sums = new EchoSums(8);
    sums.addBlock(makeSentAudio(), 0, microphone);

    const echo = sums.find();

    expect(echo.found).toBe(false);
    expect(echo.share).toBeCloseTo(0, 9);
    const [block] = sums.levelsLeft(echo);
    expect(block?.micRms).toBeCloseTo(Math.sqrt(49 / 16), 9);
    expect(block?.leftRms).toBeCloseTo(Math.sqrt(49 / 16), 9);
  });

  it.each([
    // An echo at a tenth of the level, 1, -1 and 2, which explains 6 of energy, against a sample
    // of 50 that nothing sent explains: 6 of 2,506 is 0.24% of the microphone, less than 1%.
    { name: 'below', noise: 50, found: false },
    // The same echo against a sample of 7: 6 of 55 is 10.9% of the microphone, which is more.
    { name: 'above', noise: 7, found: true },
  ])('is found when it explains 1% of the microphone or more: $name', ({ noise, found }) => {
    const microphone = makeSilence();
    microphone[8] = 1;
    microphone[9] = -1;
    microphone[11] = 2;
    // Uncorrelated with the sent audio at every delay, as it comes before it.
    microphone[1] = noise;
    const sums = new EchoSums(8);
    sums.addBlock(makeSentAudio(), 0, microphone);

    const echo = sums.find();

    expect(echo.found).toBe(found);
    // The share is the best that a delay gives, whether or not it is taken for an echo.
    expect(echo.share).toBeCloseTo(6 / (6 + noise * noise), 9);
    if (!found) {
      // What is no echo is not taken out: the whole block is left.
      const [block] = sums.levelsLeft(echo);
      expect(block?.leftRms).toBe(block?.micRms);
    }
  });

  it('has nothing to find in no block', () => {
    const echo = new EchoSums(8).find();

    expect(echo.found).toBe(false);
    expect(echo.share).toBe(0);
  });
});

describe('the echo of the sent audio in the microphone, through a short filter', () => {
  // Three impulses of the sent audio, 100, -60 and 80 at positions 10, 30 and 50, which are far
  // enough apart for a filter of three taps never to meet two of them. The microphone hears each
  // through three delays: 0.2 of it 4 samples later, 0.5 of it 5 samples later and -0.1 of it 6
  // samples later, the way a speaker and a room smear an echo, with a room of its own: a 2 at
  // position 3 and a -3 at position 60, which nothing sent explains.

  function makeImpulses(): SentAudio {
    const sent = new SentAudio(0);
    const samples = Array.from({ length: 60 }, () => 0);
    samples[10] = 100;
    samples[30] = -60;
    samples[50] = 80;
    sent.append(samples);
    return sent;
  }

  function makeSmearedMicrophone(): number[] {
    const microphone = Array.from({ length: 64 }, () => 0);
    for (const [position, amplitude] of [
      [10, 100],
      [30, -60],
      [50, 80],
    ] as const) {
      microphone[position + 4] = 0.2 * amplitude;
      microphone[position + 5] = 0.5 * amplitude;
      microphone[position + 6] = -0.1 * amplitude;
    }
    microphone[3] = 2;
    microphone[60] = -3;
    return microphone;
  }

  it('leaves the room alone once its three delays are taken out, where one delay and its scale leave more', () => {
    const sums = new EchoSums(8, 1);
    sums.addBlock(makeImpulses(), 0, makeSmearedMicrophone());

    const echo = sums.find();
    const [block] = sums.levelsLeft(echo);

    // The single delay is the strongest, 5 samples at 0.5: the sums are 0.5 * 20,000 = 10,000 against
    // the 20,000 of the impulses' own energy (100^2 + 60^2 + 80^2). The microphone holds 6,000 of echo,
    // 0.3 of 20,000, and 13 of room. The single delay and scale take out 5,000, and leave the 1,000
    // that the other two delays hold (0.04 + 0.01 of 20,000) with the room's 13: 1,013 over the
    // block's 64 samples. The filter has the three delays: it takes out all 6,000, and leaves the 13.
    expect(echo).toMatchObject({ found: true, lag: 5 });
    expect(block?.micRms).toBeCloseTo(Math.sqrt(6013 / 64), 9);
    expect(block?.leftRms).toBeCloseTo(Math.sqrt(1013 / 64), 9);
    expect(block?.filteredRms).toBeCloseTo(Math.sqrt(13 / 64), 5);
  });

  it('leaves what one delay and its scale leave when it has no tap beyond that delay', () => {
    const sums = new EchoSums(8);
    sums.addBlock(makeImpulses(), 0, makeSmearedMicrophone());

    const [block] = sums.levelsLeft(sums.find());

    expect(block?.filteredRms).toBeCloseTo(block?.leftRms ?? Number.NaN, 9);
  });

  it('takes the taps from all the blocks together, and each block has its own level left', () => {
    // The impulses, and the microphone smeared the same way, in two blocks of 32 positions: the
    // first holds the echo of the impulse at 10, which is at positions 14 to 16, and the room's 2,
    // and the second the echoes of the impulses at 30 and 50, and the room's -3.
    const sent = makeImpulses();
    const microphone = makeSmearedMicrophone();
    const sums = new EchoSums(8, 1);
    sums.addBlock(sent, 0, microphone.slice(0, 32));
    sums.addBlock(sent, 32, microphone.slice(32));

    const [first, second] = sums.levelsLeft(sums.find());

    // The three impulses give the same taps as they do in one block, and each block is left with its
    // room: the first with its 2, which is 4 of energy over 32 samples, the second with its -3,
    // which is 9 over 32.
    expect(first?.filteredRms).toBeCloseTo(Math.sqrt(4 / 32), 5);
    expect(second?.filteredRms).toBeCloseTo(Math.sqrt(9 / 32), 5);
  });

  it('leaves the whole microphone when no echo was found', () => {
    const microphone = Array.from({ length: 64 }, () => 0);
    microphone[3] = 5;
    const sums = new EchoSums(8, 1);
    sums.addBlock(makeImpulses(), 0, microphone);

    const [block] = sums.levelsLeft(sums.find());

    expect(block?.filteredRms).toBe(block?.micRms);
    expect(block?.leftRms).toBe(block?.micRms);
  });
});

describe('the levels of the blocks, over all of them', () => {
  it('are the roots of the mean energies of the blocks, each block counting for its samples', () => {
    const blocks: BlockLevels[] = [
      { samples: 4, micRms: 2, leftRms: 1, filteredRms: 0.5 },
      { samples: 12, micRms: 4, leftRms: 2, filteredRms: 1 },
    ];

    const overall = combineLevels(blocks);

    // The microphone's energy is 4 * 2^2 + 12 * 4^2 = 16 + 192 = 208 over 16 samples, which is 13,
    // what is left is 4 * 1^2 + 12 * 2^2 = 4 + 48 = 52 over 16, which is 3.25, and what the filter
    // leaves is 4 * 0.5^2 + 12 * 1^2 = 1 + 12 = 13 over 16, which is 0.8125.
    expect(overall.samples).toBe(16);
    expect(overall.micRms).toBeCloseTo(Math.sqrt(13), 12);
    expect(overall.leftRms).toBeCloseTo(Math.sqrt(3.25), 12);
    expect(overall.filteredRms).toBeCloseTo(Math.sqrt(0.8125), 12);
  });

  it('are those of the one block when there is one', () => {
    const overall = combineLevels([{ samples: 16_000, micRms: 289, leftRms: 18, filteredRms: 12 }]);

    expect(overall).toEqual({ samples: 16_000, micRms: 289, leftRms: 18, filteredRms: 12 });
  });

  it('are silence for no block', () => {
    expect(combineLevels([])).toEqual({ samples: 0, micRms: 0, leftRms: 0, filteredRms: 0 });
  });
});
