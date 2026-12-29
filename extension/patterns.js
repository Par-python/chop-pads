/*
 * Chop Pads — drum patterns.
 *
 * Each bar is 16 sixteenth-note steps per voice. Step characters set the velocity:
 *   X accent (1.0)  x normal (0.8)  o soft (0.58)  g ghost (0.3)  . rest
 * swing: percentage for the swung grid (50 = straight, 66 = triplet feel).
 * swingGrid: 16 swings the off-sixteenths, 8 swings the off-eighths.
 * late: milliseconds the snare sits behind the beat (laid-back feel).
 */
(() => {
  'use strict';
  const NS = (globalThis.ChopPads = globalThis.ChopPads || {});

  const VELOCITY = { X: 1.0, x: 0.8, o: 0.58, g: 0.3 };

  const STYLES = {
    boombap: {
      name: 'BOOM BAP',
      bpm: 90,
      swing: 57,
      swingGrid: 16,
      late: 9,
      bars: [
        {
          kick:  'X......x..X.....',
          snare: '....X.......X..g',
          hat:   'x.o.x.o.x.o.x.oo',
        },
        {
          kick:  'X......x..x..x..',
          snare: '....X..g....X...',
          hat:   'x.o.x.o.x.o.x.o.',
          hatopen: '..............x.',
        },
      ],
    },
    rock: {
      name: 'ROCK',
      bpm: 112,
      swing: 50,
      swingGrid: 16,
      late: 0,
      bars: [
        {
          kick:  'X.......X.x.....',
          snare: '....X.......X...',
          hat:   'x.o.x.o.x.o.x.o.',
        },
        {
          kick:  'X.......X.....x.',
          snare: '....X.......X...',
          hat:   'x.o.x.o.x.o.x.o.',
        },
      ],
    },
    funk: {
      name: 'FUNK',
      bpm: 100,
      swing: 53,
      swingGrid: 16,
      late: 0,
      bars: [
        {
          kick:  'X.x.......x..x..',
          snare: '....X..g.g..X..g',
          hat:   'xoooxoooxoooxo.o',
          hatopen: '..............x.',
        },
        {
          kick:  'X.x....x..x.....',
          snare: '....X..g.g..X.g.',
          hat:   'xoooxoooxoooxooo',
        },
      ],
    },
    halftime: {
      name: 'HALF-TIME',
      bpm: 140,
      swing: 54,
      swingGrid: 16,
      late: 6,
      bars: [
        {
          kick:  'X.....x.......x.',
          snare: '......g.X......g',
          hat:   'x.o.x.o.x.o.x.o.',
        },
        {
          kick:  'X.....x...x.....',
          snare: '........X...g...',
          hat:   'x.o.x.o.x.o.xoxo',
        },
      ],
    },
    shuffle: {
      name: 'SHUFFLE',
      bpm: 96,
      swing: 66,
      swingGrid: 8,
      late: 4,
      bars: [
        {
          kick:  'X.......X.x.....',
          snare: '..g.X.g...g.X.g.',
          ride:  'x.o.x.o.x.o.x.o.',
        },
        {
          kick:  'X.....x.X.......',
          snare: '..g.X.g...g.X...',
          ride:  'x.o.x.o.x.o.x.o.',
        },
      ],
    },
    disco: {
      name: 'DISCO',
      bpm: 120,
      swing: 50,
      swingGrid: 16,
      late: 0,
      bars: [
        {
          kick:    'X...X...X...X...',
          snare:   '....X.......X...',
          hat:     'o...o...o...o...',
          hatopen: '..x...x...x...x.',
        },
      ],
    },
    lofi: {
      name: 'LO-FI',
      bpm: 78,
      swing: 60,
      swingGrid: 16,
      late: 12,
      bars: [
        {
          kick:  'X.........x.....',
          stick: '....x.......x...',
          hat:   'o.g.o.g.o.g.o.gg',
        },
        {
          kick:  'X......x..x.....',
          stick: '....x.......x..g',
          hat:   'o.g.o.g.o.g.o.g.',
        },
      ],
    },
  };

  const STYLE_ORDER = ['boombap', 'rock', 'funk', 'halftime', 'shuffle', 'disco', 'lofi'];

  const blank = () => '.'.repeat(16);
  const put = (row, step, ch) => row.slice(0, step) + ch + row.slice(step + 1);
  const clearFrom = (row, from) => row.slice(0, from) + '.'.repeat(16 - from);

  /** Builds a fill bar from a groove bar. Two flavours so fills don't repeat. */
  function makeFill(groove, variant) {
    const bar = {};
    for (const [voice, row] of Object.entries(groove)) bar[voice] = row;
    if (variant === 0) {
      // Tom run across the last two beats.
      bar.kick = put(clearFrom(bar.kick || blank(), 8), 8, 'x');
      bar.snare = clearFrom(bar.snare || blank(), 8);
      bar.snare = put(put(bar.snare, 8, 'X'), 9, 'o');
      bar.tom1 = put(put(blank(), 10, 'x'), 11, 'o');
      bar.tom2 = put(put(blank(), 12, 'x'), 13, 'o');
      bar.tom3 = put(put(blank(), 14, 'X'), 15, 'x');
      for (const v of ['hat', 'hatopen', 'ride', 'stick']) if (bar[v]) bar[v] = clearFrom(bar[v], 8);
    } else {
      // Snare build on the last beat, with an open hat lift before it.
      bar.snare = put(put(put(put(clearFrom(bar.snare || blank(), 12), 12, 'g'), 13, 'o'), 14, 'x'), 15, 'X');
      for (const v of ['hat', 'ride']) if (bar[v]) bar[v] = clearFrom(bar[v], 10);
      bar.hatopen = put(clearFrom(bar.hatopen || blank(), 10), 10, 'x');
      bar.kick = put(clearFrom(bar.kick || blank(), 12), 12, 'x');
    }
    return bar;
  }

  NS.patterns = { VELOCITY, STYLES, STYLE_ORDER, makeFill };
})();
