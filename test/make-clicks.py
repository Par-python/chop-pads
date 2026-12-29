# Makes test/clicks.wav: 20 s of quiet noise with a 1 ms click exactly on every second (48 kHz).
import random, struct, wave
sr, dur = 48000, 20
w = wave.open('test/clicks.wav', 'wb')
w.setnchannels(2); w.setsampwidth(2); w.setframerate(sr)
frames = bytearray()
for i in range(sr * dur):
    x = 0.9 if i % sr < 48 else random.uniform(-0.01, 0.01)
    v = int(x * 32767)
    frames += struct.pack('<hh', v, v)
w.writeframes(bytes(frames)); w.close()
