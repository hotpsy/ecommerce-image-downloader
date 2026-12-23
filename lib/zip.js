/**
 * 极简 ZIP 打包器（仅存储、不压缩）。图片和视频本身已是压缩格式，存储模式足够，
 * 而且不依赖任何第三方库。支持 UTF-8 文件名（通用标志位 bit 11）。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time: time & 0xffff, date: day & 0xffff };
}

const encoder = new TextEncoder();

export class ZipWriter {
  constructor() {
    this.entries = [];
    this.offset = 0;
  }

  /**
   * @param {string} name      包内路径，使用 / 分隔
   * @param {Uint8Array} data  文件内容
   * @param {Date} [mtime]
   */
  add(name, data, mtime = new Date()) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const nameBytes = encoder.encode(name.replace(/\\/g, '/').replace(/^\/+/, ''));
    const crc = crc32(bytes);
    const { time, date } = dosDateTime(mtime);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // 本地文件头签名
    lv.setUint16(4, 20, true); // 解压所需版本
    lv.setUint16(6, 0x0800, true); // UTF-8 文件名
    lv.setUint16(8, 0, true); // 存储（不压缩）
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, bytes.length, true);
    lv.setUint32(22, bytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    this.entries.push({ nameBytes, bytes, crc, time, date, offset: this.offset });
    this.offset += local.length + bytes.length;
    this.entries[this.entries.length - 1].local = local;
  }

  /** 生成 ZIP 的 Blob。 */
  build() {
    const chunks = [];
    let size = 0;
    for (const e of this.entries) {
      chunks.push(e.local, e.bytes);
      size += e.local.length + e.bytes.length;
    }
    const centralStart = size;
    let centralSize = 0;
    for (const e of this.entries) {
      const cd = new Uint8Array(46 + e.nameBytes.length);
      const cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true); // 中央目录签名
      cv.setUint16(4, 20, true); // 创建版本
      cv.setUint16(6, 20, true); // 解压版本
      cv.setUint16(8, 0x0800, true); // UTF-8
      cv.setUint16(10, 0, true); // 存储
      cv.setUint16(12, e.time, true);
      cv.setUint16(14, e.date, true);
      cv.setUint32(16, e.crc, true);
      cv.setUint32(20, e.bytes.length, true);
      cv.setUint32(24, e.bytes.length, true);
      cv.setUint16(28, e.nameBytes.length, true);
      cv.setUint16(30, 0, true); // 扩展字段长度
      cv.setUint16(32, 0, true); // 注释长度
      cv.setUint16(34, 0, true); // 磁盘号
      cv.setUint16(36, 0, true); // 内部属性
      cv.setUint32(38, 0, true); // 外部属性
      cv.setUint32(42, e.offset, true); // 本地文件头偏移
      cd.set(e.nameBytes, 46);
      chunks.push(cd);
      centralSize += cd.length;
    }
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true); // 中央目录结束记录
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, this.entries.length, true);
    ev.setUint16(10, this.entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, centralStart, true);
    ev.setUint16(20, 0, true);
    chunks.push(eocd);

    return new Blob(chunks, { type: 'application/zip' });
  }
}
