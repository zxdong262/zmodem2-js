/**
 * CRC-16-XMODEM and CRC-32-ISO-HDLC checksum implementations.
 *
 * @module zmodem2-js/crc
 */

const crc16Table = new Uint16Array(256)
const crc32Table = new Uint32Array(256)
for (let byte = 0; byte < 256; byte++) {
  let c16 = byte << 8
  let c32 = byte
  for (let bit = 0; bit < 8; bit++) {
    c16 = (c16 & 0x8000) !== 0 ? (c16 << 1) ^ 0x1021 : c16 << 1
    c32 = (c32 & 1) !== 0 ? (c32 >>> 1) ^ 0xEDB88320 : c32 >>> 1
  }
  crc16Table[byte] = c16
  crc32Table[byte] = c32
}

function crc16Update (crc: number, byte: number): number {
  return ((crc << 8) & 0xFFFF) ^ crc16Table[((crc >>> 8) ^ byte) & 0xFF]
}

function crc32Update (crc: number, byte: number): number {
  return (crc >>> 8) ^ crc32Table[(crc ^ byte) & 0xFF]
}

// Each table advances one byte's contribution by another eight zero bits.
const crc32By1 = crc32Table.map(crc => crc32Update(crc, 0))
const crc32By2 = crc32By1.map(crc => crc32Update(crc, 0))
const crc32By3 = crc32By2.map(crc => crc32Update(crc, 0))

function updateCrc32Block (crc: number, data: Uint8Array): number {
  let i = 0
  for (; i + 4 <= data.length; i += 4) {
    crc = crc32By3[(crc ^ data[i]) & 0xFF] ^
      crc32By2[((crc >>> 8) ^ data[i + 1]) & 0xFF] ^
      crc32By1[((crc >>> 16) ^ data[i + 2]) & 0xFF] ^
      crc32Table[(crc >>> 24) ^ data[i + 3]]
  }
  for (; i < data.length; i++) crc = crc32Update(crc, data[i])
  return crc
}

/**
 * Computes the CRC-16-XMODEM checksum.
 * @param data - The data to compute the checksum for
 * @returns The CRC-16-XMODEM checksum
 */
export function crc16Xmodem (data: Uint8Array): number {
  let crc = 0x0000
  for (let i = 0; i < data.length; i++) {
    crc = crc16Update(crc, data[i])
  }
  return crc
}

/**
 * Computes the CRC-32-ISO-HDLC checksum.
 * @param data - The data to compute the checksum for
 * @returns The CRC-32-ISO-HDLC checksum
 */
export function crc32IsoHdlc (data: Uint8Array): number {
  return (updateCrc32Block(0xFFFFFFFF, data) ^ 0xFFFFFFFF) >>> 0
}

/**
 * A stateful, iterative CRC-16-XMODEM calculator.
 */
export class Crc16 {
  private crc: number = 0x0000

  /**
   * Creates a new CRC-16 calculator.
   */
  constructor () {
    this.crc = 0x0000
  }

  /**
   * Resets the CRC state.
   */
  reset (): void {
    this.crc = 0x0000
  }

  /**
   * Updates the CRC state with a slice of bytes.
   * @param data - The data to update with
   */
  update (data: Uint8Array): void {
    let crc = this.crc
    for (let i = 0; i < data.length; i++) {
      crc = crc16Update(crc, data[i])
    }
    this.crc = crc
  }

  /**
   * Updates the CRC state with a single byte.
   * @param byte - The byte to update with
   */
  updateByte (byte: number): void {
    this.crc = crc16Update(this.crc, byte)
  }

  /**
   * Finalizes the CRC calculation and returns the checksum.
   * @returns The CRC-16-XMODEM checksum
   */
  finalize (): number {
    return this.crc
  }
}

/**
 * A stateful, iterative CRC-32-ISO-HDLC calculator.
 */
export class Crc32 {
  private crc: number

  /**
   * Creates a new CRC-32 calculator.
   */
  constructor () {
    this.crc = 0xFFFFFFFF
  }

  /**
   * Resets the CRC state.
   */
  reset (): void {
    this.crc = 0xFFFFFFFF
  }

  /**
   * Updates the CRC state with a slice of bytes.
   * @param data - The data to update with
   */
  update (data: Uint8Array): void {
    this.crc = updateCrc32Block(this.crc, data)
  }

  /**
   * Updates the CRC state with a single byte.
   * @param byte - The byte to update with
   */
  updateByte (byte: number): void {
    this.crc = crc32Update(this.crc, byte)
  }

  /**
   * Finalizes the CRC calculation and returns the checksum.
   * @returns The CRC-32-ISO-HDLC checksum
   */
  finalize (): number {
    return (this.crc ^ 0xFFFFFFFF) >>> 0
  }
}
