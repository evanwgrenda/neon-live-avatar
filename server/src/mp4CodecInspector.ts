/**
 * Minimal zero-dependency ISO-BMFF / fMP4 init-segment codec inspector.
 * Extracts RFC 6381 codec strings (e.g. `avc1.42C01F`, `mp4a.40.2`, `opus`)
 * from `ftyp` + `moov` initialization chunks so browser MediaSource Extensions
 * receive an exact `video/mp4; codecs="..."` MIME type.
 */

const CONTAINER_BOXES = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
  'edts',
  'dinf',
]);

function toHex2(byte: number): string {
  return byte.toString(16).toUpperCase().padStart(2, '0');
}

function parseMp4aObjectType(esdsPayload: Buffer): string {
  // Walk MPEG-4 Elementary Stream Descriptor tags to find DecoderConfigDescriptor (0x04)
  // and DecoderSpecificInfo (0x05) for exact Audio Object Type (e.g. AAC-LC = 2 -> mp4a.40.2).
  let i = 4; // skip version + flags (4 bytes)
  let objectTypeIndication: number | null = null;
  let audioObjectType: number | null = null;

  const readDescrLength = (pos: number): { len: number; next: number } => {
    let len = 0;
    let p = pos;
    for (let k = 0; k < 4 && p < esdsPayload.length; k++) {
      const b = esdsPayload[p++];
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return { len, next: p };
  };

  while (i < esdsPayload.length) {
    const tag = esdsPayload[i++];
    const { len, next } = readDescrLength(i);
    i = next;
    if (tag === 0x03) {
      // ES_Descriptor: skip ES_ID (2) + flags (1)
      if (i + 3 > esdsPayload.length) break;
      const flags = esdsPayload[i + 2];
      i += 3;
      if (flags & 0x80) i += 2; // streamDependenceFlag
      if (flags & 0x40 && i < esdsPayload.length) i += 1 + esdsPayload[i]; // URL_Flag
      if (flags & 0x20) i += 2; // OCRstreamFlag
      continue;
    }
    if (tag === 0x04) {
      // DecoderConfigDescriptor: 1 byte objectTypeIndication + 12 bytes stream/buffer/bitrate
      if (i + 13 > esdsPayload.length) break;
      objectTypeIndication = esdsPayload[i];
      i += 13;
      continue;
    }
    if (tag === 0x05) {
      // DecoderSpecificInfo: top 5 bits are AudioObjectType (2 = AAC-LC)
      if (i < esdsPayload.length) {
        audioObjectType = (esdsPayload[i] >> 3) & 0x1f;
      }
      break;
    }
    i += len;
  }

  if (objectTypeIndication === 0x40 && audioObjectType && audioObjectType > 0) {
    return `mp4a.40.${audioObjectType}`;
  }
  if (objectTypeIndication !== null) {
    return `mp4a.${objectTypeIndication.toString(16)}`;
  }
  return 'mp4a.40.2';
}

function collectCodecs(buf: Buffer, start: number, end: number, found: string[]): void {
  let offset = start;
  while (offset + 8 <= end) {
    const size = buf.readUInt32BE(offset);
    if (size < 8 || offset + size > end) break;
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const bodyStart = offset + 8;
    const bodyEnd = offset + size;

    if (CONTAINER_BOXES.has(type)) {
      collectCodecs(buf, bodyStart, bodyEnd, found);
    } else if (type === 'stsd') {
      // FullBox (4) + entry_count (4)
      if (bodyStart + 8 <= bodyEnd) {
        collectCodecs(buf, bodyStart + 8, bodyEnd, found);
      }
    } else if (type === 'avc1' || type === 'avc3') {
      // VisualSampleEntry fixed header is 78 bytes after 8-byte box header
      const before = found.length;
      if (bodyStart + 78 <= bodyEnd) {
        collectCodecs(buf, bodyStart + 78, bodyEnd, found);
      }
      if (found.length === before) {
        found.push(`${type}.42C01F`);
      }
    } else if (type === 'avcC') {
      // AVCDecoderConfigurationRecord: version(0), profile(1), compat(2), level(3)
      if (bodyStart + 4 <= bodyEnd) {
        const profile = toHex2(buf[bodyStart + 1]);
        const compat = toHex2(buf[bodyStart + 2]);
        const level = toHex2(buf[bodyStart + 3]);
        found.push(`avc1.${profile}${compat}${level}`);
      }
    } else if (type === 'mp4a') {
      // AudioSampleEntry fixed header is 28 bytes after 8-byte box header
      const before = found.length;
      if (bodyStart + 28 <= bodyEnd) {
        collectCodecs(buf, bodyStart + 28, bodyEnd, found);
      }
      if (found.length === before) {
        found.push('mp4a.40.2');
      }
    } else if (type === 'esds') {
      found.push(parseMp4aObjectType(buf.subarray(bodyStart, bodyEnd)));
    } else if (type === 'Opus' || type === 'opus') {
      found.push('opus');
    }

    offset += size;
  }
}

/**
 * Inspects an MP4 buffer; if it is an initialization segment containing `moov`,
 * returns `video/mp4; codecs="..."`. Returns `null` for media-only fragments (`moof`/`mdat`).
 */
export function detectMp4MimeWithCodecs(buffer: Buffer): string | null {
  if (buffer.length < 16) return null;
  const codecs: string[] = [];
  collectCodecs(buffer, 0, buffer.length, codecs);
  const unique = Array.from(new Set(codecs));
  if (unique.length === 0) return null;
  return `video/mp4; codecs="${unique.join(', ')}"`;
}
