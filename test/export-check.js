// Export timing check. Open /test/harness.html?src=/test/clicks.wav (generate clicks.wav
// first: a 1 ms click exactly on every second), then run `await runExportCheck()` in the console.
// Each exported chop should start right on a click (offset ≈ 0 ms).
window.runExportCheck = async (snap = false) => {
  const D = ChopPads.debug;
  D.keepExports = true;
  const chops = { 1: 2, 2: 5, 3: 9.5, 4: 13 }; // chop 3 starts half-way between clicks
  D.state.cues = Object.fromEntries(Object.entries(chops).map(([p, t]) => [p, { t, speed: 1, pitch: 0 }]));
  D.render();
  await D.exportChops({ snap });
  const z = D.lastExport;
  if (!z) return 'no export';
  const dv = new DataView(z.buffer, z.byteOffset, z.byteLength);
  const files = [];
  let o = 0;
  while (dv.getUint32(o, true) === 0x04034b50) {
    const size = dv.getUint32(o + 18, true);
    const nameLen = dv.getUint16(o + 26, true);
    const name = new TextDecoder().decode(z.subarray(o + 30, o + 30 + nameLen));
    files.push({ name, data: z.subarray(o + 30 + nameLen, o + 30 + nameLen + size) });
    o += 30 + nameLen + size;
  }
  const out = [];
  for (const f of files.filter((f) => f.name.endsWith('.wav'))) {
    const w = new DataView(f.data.buffer, f.data.byteOffset, f.data.byteLength);
    const sr = w.getUint32(24, true);
    const n = (f.data.length - 44) / 6;
    const clicks = [];
    for (let i = 0; i < n && clicks.length < 3; i++) {
      const b = 44 + i * 6;
      let v = f.data[b] | (f.data[b + 1] << 8) | (f.data[b + 2] << 16);
      if (v & 0x800000) v -= 0x1000000;
      if (Math.abs(v) / 8388607 > 0.5) {
        clicks.push(+((i / sr) * 1000).toFixed(1));
        i += sr / 2; // skip past this click
      }
    }
    out.push({ file: f.name, seconds: +(n / sr).toFixed(3), clicksAtMs: clicks });
  }
  return { snap, sampleRate: out.length ? undefined : null, files: out, notes: files.find((f) => f.name === 'chops.txt') ? 'chops.txt ok' : 'missing notes' };
};
