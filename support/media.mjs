import { crc32, deflateSync } from 'node:zlib';

const num = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const concat = (...parts) => Buffer.concat(parts);
const chunk = (type, value) => {
  const data = concat(Buffer.from(type), value);
  return concat(num(value.length), data, num(crc32(data)));
};
export const png = (w, h) => concat(
  Buffer.from('89504e470d0a1a0a', 'hex'),
  chunk('IHDR', concat(num(w), num(h), Buffer.from([8, 2, 0, 0, 0]))),
  chunk('IDAT', deflateSync(Buffer.alloc(h * (w * 3 + 1)))),
  chunk('IEND', Buffer.alloc(0))
);

// Synthetic container headers only. These fixtures exercise metadata parsing,
// and intentionally do not stand in for actual browser playback.
const box = (type, ...parts) => {
  const data = concat(...parts);
  return concat(num(data.length + 8), Buffer.from(type), data);
};
export function movie(seconds, audio = true, codec = 'avc1') {
  const picture = Buffer.alloc(78);
  picture.writeUInt16BE(640, 24);
  picture.writeUInt16BE(360, 26);
  const stsd = box('stsd', num(0), num(1), box(codec, picture, box('avcC', Buffer.alloc(7))));
  const handler = type => box('hdlr', Buffer.alloc(8), Buffer.from(type));
  const v = box('trak', box('mdia', handler('vide'), box('minf', box('stbl', stsd))));
  const a = box('trak', box('mdia', handler('soun')));
  const info = box('mvhd', Buffer.alloc(12), num(1000), num(seconds * 1000));
  return concat(box('ftyp', Buffer.from('isom'), num(0)), box('mdat', num(1)),
    box('moov', info, v, audio ? a : Buffer.alloc(0)));
}
