/*
 * PNG固有の逐次メタデータスキャナ。
 * parser.js と pako.js が先に classic script として読み込まれる前提で動作する。
 */
(function installPngMetadataScanner(globalObject) {
    'use strict';

    const PNG_SIGNATURE = new Uint8Array([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    ]);
    const PNG_SIGNATURE_LENGTH = PNG_SIGNATURE.length;
    const CHUNK_LENGTH_BYTES = 4;
    const CHUNK_TYPE_BYTES = 4;
    const CHUNK_CRC_BYTES = 4;
    const IHDR_DATA_LENGTH = 13;
    const IEND_DATA_LENGTH = 0;
    const STEALTH_SIGNATURE_BITS = 'stealth_pnginfo'.length * 8;
    const STEALTH_LENGTH_BITS = 32;
    const STEALTH_HEADER_BITS = STEALTH_SIGNATURE_BITS + STEALTH_LENGTH_BITS;
    const MAX_PNG_DIMENSION = 16384;
    const MAX_ROW_BYTES = 1024 * 1024;
    // IDAT展開量の上限。行構造検証が巨大なdecoded領域を許可しないようにする。
    const MAX_DECODED_BYTES = 512 * 1024 * 1024;
    const MAX_STEALTH_COMPRESSED_BYTES = 8 * 1024 * 1024;
    const MAX_STEALTH_METADATA_BYTES = 8 * 1024 * 1024;
    const MAX_TEXT_CHUNK_BYTES = 8 * 1024 * 1024;
    const MAX_EXIF_CHUNK_PREFIX_BYTES = 64 * 1024;
    // eXIf の取り込みバッファに確保してよい絶対上限。宣言長をそのまま確保すると、
    // 巨大な宣言長を持つ細工 PNG で確保に失敗する。これを超える宣言は resource
    // limit として扱い、先頭の取り込みもしない。
    const MAX_EXIF_CAPTURE_BYTES = 16 * 1024 * 1024;
    // 走査を打ち切った上限を、結果の debug.limited で区別できる名前へ対応づける。
    const LIMIT_REASON_NAMES = Object.freeze({
        MAX_TEXT_CHUNK_BYTES: 'png-text-chunk-limit',
        MAX_ZTXT_COMPRESSED_BYTES: 'png-ztxt-limit',
        MAX_DECODED_BYTES: 'png-decoded-limit',
        MAX_STEALTH_COMPRESSED_BYTES: 'png-stealth-compressed-limit',
        MAX_STEALTH_METADATA_BYTES: 'png-stealth-metadata-limit',
        MAX_EXIF_CHUNK_PREFIX_BYTES: 'png-exif-prefix-limit',
        MAX_TRAILING_BYTES: 'png-trailing-limit',
        MAX_PNG_DIMENSION: 'png-dimension-limit',
        MAX_ROW_BYTES: 'png-row-limit',
    });

    function limitReasonForName(name) {
        if (typeof name !== 'string' || !name) return null;
        return LIMIT_REASON_NAMES[name] || `png-limit:${name}`;
    }
    const MAX_STEALTH_HEADER_ROWS = 160;
    const MAX_STEALTH_PIXELS = 1 << 25; // 33,554,432
    const MAX_IDAT_INFLATE_PUSH_BYTES = 4 * 1024;
    const BITS_PER_BYTE = 8;
    const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
    const PNG_FILTER_TYPES = Object.freeze([0, 1, 2, 3, 4]);
    const PNG_CHANNEL_COUNTS = Object.freeze({
        0: 1,
        2: 3,
        3: 1,
        4: 2,
        6: 4,
    });
    const ADAM7_PASS_DEFINITIONS = Object.freeze([
        Object.freeze({ startX: 0, startY: 0, stepX: 8, stepY: 8 }),
        Object.freeze({ startX: 4, startY: 0, stepX: 8, stepY: 8 }),
        Object.freeze({ startX: 0, startY: 4, stepX: 4, stepY: 8 }),
        Object.freeze({ startX: 2, startY: 0, stepX: 4, stepY: 4 }),
        Object.freeze({ startX: 0, startY: 2, stepX: 2, stepY: 4 }),
        Object.freeze({ startX: 1, startY: 0, stepX: 2, stepY: 2 }),
        Object.freeze({ startX: 0, startY: 1, stepX: 1, stepY: 2 }),
    ]);
    const STATUS_NORMAL = 'normal';
    const STATUS_STEALTH = 'stealth';
    const STATUS_NOT_FOUND = 'not-found';
    const STATUS_INVALID = 'invalid-png';
    const STATUS_RESOURCE_LIMIT = 'resource-limit';
    const END_VALID_IEND = 'valid-iend';
    const END_TRUNCATED = 'truncated-input';
    const END_STRUCTURAL = 'structural-invalidity';
    const END_RESOURCE = 'whole-scan-resource-limit';
    const END_INTENTIONAL_STOP = 'intentional-stealth-stop';
    const CHUNK_IHDR = 'IHDR';
    const CHUNK_PLTE = 'PLTE';
    const PLTE_ENTRY_BYTES = 3;
    const MIN_PLTE_ENTRIES = 1;
    const MAX_PLTE_ENTRIES = 256;
    const PNG_PALETTE_MAX_ENTRIES = Object.freeze({
        1: 2,
        2: 4,
        4: 16,
        8: 256,
    });
    const CHUNK_IDAT = 'IDAT';
    const CHUNK_IEND = 'IEND';
    const CHUNK_TEXT = 'tEXt';
    const CHUNK_ITXT = 'iTXt';
    const CHUNK_ZTXT = 'zTXt';
    const CHUNK_EXIF = 'eXIf';
    const ZTXT_PREVIEW_BYTES = 128;
    const MAX_ZTXT_COMPRESSED_BYTES = 2 * 1024 * 1024;
    const MAX_TRAILING_BYTES = 1024 * 1024;
    const ZTXT_ALLOWED_KEYWORDS = new Set([
        'parameters', 'prompt', 'workflow', 'generation_data',
        'Comment', 'Description', 'Software', 'Source',
        // 旧 InvokeAI は `Dream` キーに記録を zTXt で書く。
        'Dream',
    ]);
    const TEXT_INFLATE_CHUNK_SIZE = 16 * 1024;
    const LAYOUTS = Object.freeze({
        '2:8': Object.freeze({ bytesPerPixel: 3, pixelStride: 3, candidates: ['RGB'], offsets: [0, 1, 2] }),
        '2:16': Object.freeze({ bytesPerPixel: 6, pixelStride: 6, candidates: ['RGB'], offsets: [1, 3, 5] }),
        '4:8': Object.freeze({ bytesPerPixel: 2, pixelStride: 2, candidates: ['Alpha'], offsets: [1] }),
        '4:16': Object.freeze({ bytesPerPixel: 4, pixelStride: 4, candidates: ['Alpha'], offsets: [3] }),
        '6:8': Object.freeze({ bytesPerPixel: 4, pixelStride: 4, candidates: ['RGB', 'Alpha'], offsets: [0, 1, 2, 3] }),
        '6:16': Object.freeze({ bytesPerPixel: 8, pixelStride: 8, candidates: ['RGB', 'Alpha'], offsets: [1, 3, 5, 7] }),
    });
    const STEALTH_SIGNATURES = Object.freeze({
        stealth_pnginfo: Object.freeze({ mode: 'Alpha', compressed: false }),
        stealth_pngcomp: Object.freeze({ mode: 'Alpha', compressed: true }),
        stealth_rgbinfo: Object.freeze({ mode: 'RGB', compressed: false }),
        stealth_rgbcomp: Object.freeze({ mode: 'RGB', compressed: true }),
    });
    const DANGEROUS_KEYWORDS = new Set(['__proto__', 'prototype', 'constructor']);

    class PngScannerDependencyError extends Error {
        constructor(message) {
            super(message);
            this.name = 'PngScannerDependencyError';
        }
    }

    class PngStructuralError extends Error {
        constructor(message, offset) {
            super(message);
            this.name = 'PngStructuralError';
            this.offset = offset;
        }
    }

    class PngResourceLimitError extends Error {
        constructor(limit, observed, offset) {
            super(`PNG resource limit exceeded: ${limit}`);
            this.name = 'PngResourceLimitError';
            this.limit = limit;
            this.observed = observed;
            this.offset = offset;
        }
    }

    class DiagnosticCollector {
        constructor() {
            this.entries = [];
        }

        add(entry) {
            this.entries.push(Object.assign({}, entry));
        }

        snapshot() {
            return this.entries.map((entry) => Object.assign({}, entry));
        }
    }

    function requireDependencies() {
        const crcNames = ['createCrc32State', 'updateCrc32', 'finalizeCrc32'];
        const missingCrc = crcNames.filter((name) => typeof globalObject[name] !== 'function');
        if (missingCrc.length > 0) {
            throw new PngScannerDependencyError(`PNG scanner requires parser.js incremental CRC API: ${missingCrc.join(', ')}`);
        }
        if (typeof globalObject.extractExifPayload !== 'function') {
            throw new PngScannerDependencyError('PNG scanner requires parser.js EXIF extraction API.');
        }
    }

    function hasPako() {
        return globalObject.pako && typeof globalObject.pako.Inflate === 'function';
    }

    function toUint8Array(value) {
        if (value instanceof Uint8Array) return value;
        if (value instanceof ArrayBuffer) return new Uint8Array(value);
        if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        throw new TypeError('PNG scanner input must be an ArrayBuffer or Uint8Array.');
    }

    function readUint32(view, offset) {
        return (((view[offset] * 0x1000000) + (view[offset + 1] << 16) +
            (view[offset + 2] << 8) + view[offset + 3]) >>> 0);
    }

    function bytesEqual(left, right) {
        if (left.length !== right.length) return false;
        for (let index = 0; index < left.length; index += 1) {
            if (left[index] !== right[index]) return false;
        }
        return true;
    }

    function ascii(bytes) {
        let result = '';
        for (let index = 0; index < bytes.length; index += 1) result += String.fromCharCode(bytes[index]);
        return result;
    }

    function isChunkTypeByte(byte) {
        return (byte >= 0x41 && byte <= 0x5A) || (byte >= 0x61 && byte <= 0x7A);
    }

    function isCriticalType(typeBytes) {
        return (typeBytes[0] & 0x20) === 0;
    }

    function isSafeKeyword(keyword) {
        return !DANGEROUS_KEYWORDS.has(keyword);
    }

    function decodeLatin1(bytes) {
        let result = '';
        for (let index = 0; index < bytes.length; index += 1) result += String.fromCharCode(bytes[index]);
        return result;
    }

    function decodeUtf8Strict(bytes) {
        return UTF8_FATAL_DECODER.decode(bytes);
    }

    /**
     * 不正な列を置換文字にしつつ UTF-8 として復号する（例外を投げない）。
     * 部分復号の接頭辞は途中で切れているため、stric な復号は使えない。
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function decodeUtf8(bytes) {
        const codes = [];
        let index = 0;
        while (index < bytes.length) {
            const byte = bytes[index];
            if (byte < 0x80) {
                codes.push(byte);
                index += 1;
                continue;
            }
            let needed = 0;
            let codePoint = 0;
            if (byte >= 0xc2 && byte <= 0xdf) { needed = 1; codePoint = byte & 0x1f; }
            else if (byte >= 0xe0 && byte <= 0xef) { needed = 2; codePoint = byte & 0x0f; }
            else if (byte >= 0xf0 && byte <= 0xf4) { needed = 3; codePoint = byte & 0x07; }
            if (needed === 0) {
                codes.push(0xfffd);
                index += 1;
                continue;
            }
            if (index + needed >= bytes.length) {
                codes.push(0xfffd);
                break;
            }
            let valid = true;
            for (let offset = 1; offset <= needed; offset += 1) {
                const next = bytes[index + offset];
                if ((next & 0xc0) !== 0x80) { valid = false; break; }
                codePoint = (codePoint << 6) | (next & 0x3f);
            }
            if (!valid || codePoint > 0x10ffff) {
                codes.push(0xfffd);
                index += 1;
                continue;
            }
            if (codePoint > 0xffff) {
                const adjusted = codePoint - 0x10000;
                codes.push(0xd800 + (adjusted >> 10), 0xdc00 + (adjusted & 0x3ff));
            } else {
                codes.push(codePoint);
            }
            index += needed + 1;
        }
        // 巨大な配列を一度に渡さないよう、4K 文字ずつ連結する。
        let text = '';
        for (let start = 0; start < codes.length; start += 4096) {
            text += String.fromCharCode.apply(null, codes.slice(start, start + 4096));
        }
        return text;
    }

    function findZero(bytes, start) {
        for (let index = start; index < bytes.length; index += 1) {
            if (bytes[index] === 0) return index;
        }
        return -1;
    }

    function getSafeTextKeyword(data) {
        const separator = findZero(data, 0);
        if (separator <= 0 || separator > 79) return null;
        for (let index = 0; index < separator; index += 1) {
            const byte = data[index];
            if (byte < 0x20 || (byte > 0x7E && byte < 0xA1)) return null;
        }
        const keyword = decodeLatin1(data.subarray(0, separator));
        return isSafeKeyword(keyword) ? keyword : null;
    }

    function addTextDiagnostic(collector, type, offset, detail, keyword, limit, observed) {
        const entry = { category: 'text-chunk-local-discard', chunkType: type, offset, detail };
        if (keyword && isSafeKeyword(keyword)) entry.keyword = keyword;
        if (limit) entry.limit = limit;
        if (observed !== undefined) entry.observed = observed;
        collector.add(entry);
    }

    function addUnsupportedDiagnostic(collector, detail, observed) {
        collector.add({ category: 'unsupported-stealth', detail, observed });
    }

    function isValidIhdrCombination(bitDepth, colorType, interlace) {
        const allowedBitDepths = {
            0: [1, 2, 4, 8, 16],
            2: [8, 16],
            3: [1, 2, 4, 8],
            4: [8, 16],
            6: [8, 16],
        };
        return (interlace === 0 || interlace === 1) &&
            Object.prototype.hasOwnProperty.call(allowedBitDepths, colorType) &&
            allowedBitDepths[colorType].includes(bitDepth);
    }

    function makeLayout(width, height, bitDepth, colorType, interlace, collector, offset) {
        if (width === 0 || height === 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
            throw new PngResourceLimitError('MAX_PNG_DIMENSION', Math.max(width, height), offset);
        }
        const layout = LAYOUTS[`${colorType}:${bitDepth}`];
        if (interlace !== 0 || !layout) {
            addUnsupportedDiagnostic(collector, 'unsupported PNG stealth layout', { bitDepth, colorType, interlace });
            return null;
        }
        const rowBytes = width * layout.bytesPerPixel;
        if (!Number.isSafeInteger(rowBytes) || rowBytes > MAX_ROW_BYTES) {
            throw new PngResourceLimitError('MAX_ROW_BYTES', rowBytes, offset);
        }
        return Object.assign({ width, height, bitDepth, colorType, interlace, rowBytes }, layout);
    }

    function getPassExtent(size, start, step) {
        if (size <= start) return 0;
        return Math.floor((size - 1 - start) / step) + 1;
    }

    function calculateStructureRowBytes(width, channels, bitDepth, offset) {
        const rowBits = width * channels * bitDepth;
        const rowBytes = Math.ceil(rowBits / BITS_PER_BYTE);
        if (!Number.isSafeInteger(rowBytes) || rowBytes > MAX_ROW_BYTES) {
            throw new PngResourceLimitError('MAX_ROW_BYTES', rowBytes, offset);
        }
        return rowBytes;
    }

    function makeStructureLayout(width, height, bitDepth, colorType, interlace, offset) {
        const channels = PNG_CHANNEL_COUNTS[colorType];
        const passes = [];
        const definitions = interlace === 0
            ? [{ startX: 0, startY: 0, stepX: 1, stepY: 1 }]
            : ADAM7_PASS_DEFINITIONS;
        for (const definition of definitions) {
            const passWidth = getPassExtent(width, definition.startX, definition.stepX);
            const passHeight = getPassExtent(height, definition.startY, definition.stepY);
            if (passWidth === 0 || passHeight === 0) continue;
            passes.push({
                width: passWidth,
                height: passHeight,
                rowBytes: calculateStructureRowBytes(passWidth, channels, bitDepth, offset),
            });
        }
        let expectedDecodedBytes = 0;
        for (const pass of passes) {
            expectedDecodedBytes += pass.height * (pass.rowBytes + 1);
            if (!Number.isSafeInteger(expectedDecodedBytes) || expectedDecodedBytes > MAX_DECODED_BYTES) {
                throw new PngResourceLimitError('MAX_DECODED_BYTES', expectedDecodedBytes, offset);
            }
        }
        return {
            width,
            height,
            bitDepth,
            colorType,
            interlace,
            channels,
            passes,
            expectedDecodedBytes,
        };
    }

    function paeth(left, above, upperLeft) {
        const predictor = left + above - upperLeft;
        const leftDistance = Math.abs(predictor - left);
        const aboveDistance = Math.abs(predictor - above);
        const upperLeftDistance = Math.abs(predictor - upperLeft);
        if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) return left;
        if (aboveDistance <= upperLeftDistance) return above;
        return upperLeft;
    }

    function unpackSignature(bytes) {
        return ascii(bytes);
    }

    function makeCandidate(mode, width, height, totalBits, salvage = false) {
        const channelCount = mode === 'RGB' ? 3 : 1;
        const pendingRows = Math.min(height, MAX_STEALTH_HEADER_ROWS);
        const pendingBitCount = width * pendingRows * channelCount;
        return {
            mode,
            state: 'UNDECIDED',
            signature: null,
            compressed: false,
            bitLength: null,
            payload: null,
            observedPayload: null,
            observedCount: 0,
            totalBits,
            header: new Uint8Array(Math.ceil(STEALTH_HEADER_BITS / 8)),
            observedHeader: new Uint8Array(Math.ceil(STEALTH_HEADER_BITS / 8)),
            observedHeaderCount: 0,
            pendingBits: new Uint8Array(Math.ceil(pendingBitCount / 8)),
            pendingSeen: new Uint8Array(Math.ceil(pendingBitCount / 8)),
            pendingRows,
            channelCount,
            result: null,
            released: false,
            // 明示操作の走査だけ、復号失敗時に部分復号（サルベージ）を試す。
            salvage: salvage === true,
            width,
            height,
        };
    }

    function candidateReject(candidate, detail) {
        candidate.state = 'REJECTED';
        candidate.rejectionDetail = detail;
        candidate.payload = null;
        candidate.observedPayload = null;
        candidate.pendingBits = null;
        candidate.pendingSeen = null;
    }

    function setPackedBit(bytes, bitIndex, value) {
        if (value) bytes[bitIndex >>> 3] |= (1 << (7 - (bitIndex & 7)));
    }

    function getPackedUint32(bytes, offset) {
        return (((bytes[offset] * 0x1000000) + (bytes[offset + 1] << 16) +
            (bytes[offset + 2] << 8) + bytes[offset + 3]) >>> 0);
    }

    function getPackedBit(bytes, bitIndex) {
        return (bytes[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
    }

    function getPendingBitIndex(candidate, bitIndex) {
        let x;
        let y;
        let channel = 0;
        if (candidate.mode === 'Alpha') {
            x = Math.floor(bitIndex / candidate.height);
            y = bitIndex % candidate.height;
        } else {
            const pixelIndex = Math.floor(bitIndex / 3);
            channel = bitIndex % 3;
            x = Math.floor(pixelIndex / candidate.height);
            y = pixelIndex % candidate.height;
        }
        if (y >= candidate.pendingRows || x >= candidate.width) return -1;
        return (y * candidate.width + x) * candidate.channelCount + channel;
    }

    function rememberPendingBit(candidate, bitIndex, value) {
        const pendingIndex = getPendingBitIndex(candidate, bitIndex);
        if (pendingIndex < 0) return;
        setPackedBit(candidate.pendingSeen, pendingIndex, true);
        if (value) setPackedBit(candidate.pendingBits, pendingIndex, true);
    }

    function consumePayloadBit(candidate, payloadBit, value, collector, offset) {
        if (payloadBit < 0 || payloadBit >= candidate.bitLength) return;
        const observedByte = payloadBit >>> 3;
        const observedMask = 1 << (7 - (payloadBit & 7));
        if ((candidate.observedPayload[observedByte] & observedMask) !== 0) return;
        candidate.observedPayload[observedByte] |= observedMask;
        setPackedBit(candidate.payload, payloadBit, value);
        candidate.observedCount += 1;
        if (candidate.observedCount === candidate.bitLength) {
            candidate.state = 'COMPLETE';
            candidate.result = decodeStealthCandidate(candidate, collector, offset);
            candidate.observedPayload = null;
            if (candidate.result) {
                candidate.payload = null;
            } else if (candidate.salvage) {
                // 他の候補の完全復号を先に試すため、ここでは復号し直さず保持する。
                candidate.state = 'SALVAGE_PENDING';
            } else {
                candidate.payload = null;
                candidateReject(candidate, 'stealth payload decoding failed');
            }
        }
    }

    function replayPendingPayload(candidate, collector, offset) {
        if (!candidate.pendingSeen || candidate.bitLength === 0) return;
        for (let y = 0; y < candidate.pendingRows; y += 1) {
            for (let x = 0; x < candidate.width; x += 1) {
                for (let channel = 0; channel < candidate.channelCount; channel += 1) {
                    const pendingIndex = (y * candidate.width + x) * candidate.channelCount + channel;
                    if (!getPackedBit(candidate.pendingSeen, pendingIndex)) continue;
                    const pixelIndex = x * candidate.height + y;
                    const bitIndex = candidate.mode === 'Alpha'
                        ? pixelIndex
                        : pixelIndex * 3 + channel;
                    const payloadBit = bitIndex - STEALTH_HEADER_BITS;
                    if (payloadBit >= 0 && payloadBit < candidate.bitLength) {
                        consumePayloadBit(
                            candidate,
                            payloadBit,
                            getPackedBit(candidate.pendingBits, pendingIndex),
                            collector,
                            offset,
                        );
                    }
                    if (candidate.state === 'COMPLETE' || candidate.state === 'REJECTED' ||
                        candidate.state === 'SALVAGE_PENDING') {
                        candidate.pendingBits = null;
                        candidate.pendingSeen = null;
                        return;
                    }
                }
            }
        }
        candidate.pendingBits = null;
        candidate.pendingSeen = null;
    }

    function setCandidateBit(candidate, bitIndex, value, collector, offset) {
        if (candidate.state === 'REJECTED' || candidate.state === 'COMPLETE' ||
            candidate.state === 'SALVAGE_PENDING' || candidate.released) return;
        if (bitIndex >= candidate.totalBits) {
            candidateReject(candidate, 'stealth coordinate range exhausted');
            return;
        }
        if (bitIndex < STEALTH_HEADER_BITS) {
            const observedByte = bitIndex >>> 3;
            const observedMask = 1 << (7 - (bitIndex & 7));
            if ((candidate.observedHeader[observedByte] & observedMask) !== 0) return;
            candidate.observedHeader[observedByte] |= observedMask;
            candidate.observedHeaderCount += 1;
            setPackedBit(candidate.header, bitIndex, value);
            if (candidate.observedHeaderCount !== STEALTH_HEADER_BITS) return;
            const signature = unpackSignature(candidate.header.slice(0, STEALTH_SIGNATURE_BITS / 8));
            const signatureInfo = STEALTH_SIGNATURES[signature];
            if (!signatureInfo || signatureInfo.mode !== candidate.mode) {
                candidateReject(candidate, 'stealth signature mismatch');
                return;
            }
            candidate.signature = signature;
            candidate.compressed = signatureInfo.compressed;
            candidate.state = 'MATCHED';
            candidate.state = 'READING_LENGTH';
            candidate.bitLength = getPackedUint32(candidate.header, STEALTH_SIGNATURE_BITS / 8);
            const byteLimit = candidate.compressed ? MAX_STEALTH_COMPRESSED_BYTES : MAX_STEALTH_METADATA_BYTES;
            if ((candidate.bitLength & 7) !== 0) {
                candidateReject(candidate, 'stealth bit length is not byte aligned');
            } else if (candidate.bitLength > byteLimit * 8) {
                throw new PngResourceLimitError(candidate.compressed ? 'MAX_STEALTH_COMPRESSED_BYTES' : 'MAX_STEALTH_METADATA_BYTES', candidate.bitLength / 8, offset);
            } else if (STEALTH_HEADER_BITS + candidate.bitLength > candidate.totalBits) {
                candidateReject(candidate, 'stealth payload exceeds image coordinates');
            } else {
                candidate.payload = new Uint8Array(candidate.bitLength / 8);
                candidate.observedPayload = new Uint8Array(Math.ceil(candidate.bitLength / 8));
                candidate.observedCount = 0;
                if (candidate.bitLength === 0) {
                    candidate.state = 'COMPLETE';
                    candidate.result = decodeStealthCandidate(candidate, collector, offset);
                    candidate.observedPayload = null;
                    candidate.payload = null;
                    if (!candidate.result) candidateReject(candidate, 'empty stealth payload decoding failed');
                } else {
                    candidate.state = 'READING_PAYLOAD';
                    replayPendingPayload(candidate, collector, offset);
                }
            }
            return;
        }
        if (candidate.state !== 'READING_PAYLOAD') {
            rememberPendingBit(candidate, bitIndex, value);
            return;
        }
        const payloadBit = bitIndex - STEALTH_HEADER_BITS;
        if (payloadBit >= candidate.bitLength) return;
        consumePayloadBit(candidate, payloadBit, value, collector, offset);
    }

    const STEALTH_INFLATE_CHUNK_SIZE = 16 * 1024;
    // 署名プローブ（追補5 A'）。ヘッド範囲にある IDAT の先頭だけを対象にする。
    const PROBE_MAX_COMPRESSED_BYTES = 512 * 1024;
    const PROBE_INFLATE_CHUNK_SIZE = 8 * 1024;
    // pako へは 1 回に渡す量を小さく区切り、必要な行が揃った時点で止める。
    // 圧縮率の高い入力（ゼロ埋め等）では、チャンク全体を渡すと必要行を超えて
    // 展開してしまうため（実測: 64KB の圧縮データで 148ms → 7.4ms）。
    const PROBE_INFLATE_SLICE_BYTES = 4 * 1024;
    const PROBE_MAX_CHUNKS = 4096;

    // サルベージでは展開チャンクを小さくして、破綻までに出た出力を接頭辞として
    // 回収する（pako は出力バッファが満ちるまでチャンクを出さないため、回収量は
    // チャンク粒度で決まる）。
    const STEALTH_SALVAGE_CHUNK_SIZE = 64;

    /**
     * Stealth ペイロードを展開する。失敗しても、それまでに出た出力を返す。
     * @param {Uint8Array} bytes
     * @param {number} offset
     * @param {number} [chunkSize]
     * @returns {{status:'full'|'partial'|'failed', bytes:Uint8Array}}
     */
    function inflateStealthPayloadDetailed(bytes, offset, chunkSize = STEALTH_INFLATE_CHUNK_SIZE) {
        if (!hasPako()) throw new PngScannerDependencyError('PNG scanner requires pako.Inflate for gzip Stealth payload.');
        let outputSize = 0;
        let overflow = false;
        const outputParts = [];
        const inflator = new globalObject.pako.Inflate({ chunkSize });
        // 上限を超えた時点で展開を止める。onData の例外は pako の展開ループを
        // 抜けるので、爆弾のように出力が伸び続ける入力でもコストを払い切らない。
        const limitError = new PngResourceLimitError('MAX_STEALTH_METADATA_BYTES', 0, offset);
        inflator.onData = (chunk) => {
            const part = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            outputSize += part.length;
            if (outputSize > MAX_STEALTH_METADATA_BYTES) {
                overflow = true;
                throw limitError;
            }
            outputParts.push(part.slice());
        };
        inflator.onEnd = function onStealthInflateEnd(status) {
            this.err = status;
            this.msg = this.strm && this.strm.msg ? this.strm.msg : '';
        };
        let pushed = false;
        try {
            pushed = inflator.push(bytes, true);
        } catch (error) {
            if (!overflow) throw error;
        }
        if (overflow) {
            limitError.observed = outputSize;
            throw limitError;
        }
        const completed = Boolean(pushed && inflator.err === 0 && inflator.ended);
        const output = new Uint8Array(outputSize);
        let cursor = 0;
        for (const part of outputParts) {
            output.set(part, cursor);
            cursor += part.length;
        }
        if (completed) return { status: 'full', bytes: output };
        return { status: output.length > 0 ? 'partial' : 'failed', bytes: output };
    }

    function inflateStealthPayload(bytes, offset) {
        const result = inflateStealthPayloadDetailed(bytes, offset);
        return result.status === 'full' ? result.bytes : null;
    }

    /**
     * ヘッド範囲にある IDAT の先頭だけを集める（追加取得はしない）。
     * @param {Uint8Array} bytes
     * @returns {Array<Uint8Array>}
     */
    function collectIdatPrefixParts(bytes) {
        const parts = [];
        let collected = 0;
        let offset = PNG_SIGNATURE_LENGTH;
        let chunks = 0;
        while (offset + 8 <= bytes.length) {
            if (++chunks > PROBE_MAX_CHUNKS) break;
            const size = readUint32(bytes, offset);
            const type = ascii(bytes.subarray(offset + 4, offset + 8));
            const payloadStart = offset + 8;
            if (type === CHUNK_IDAT) {
                const available = Math.min(size, Math.max(0, bytes.length - payloadStart));
                const remaining = PROBE_MAX_COMPRESSED_BYTES - collected;
                const take = Math.max(0, Math.min(available, remaining));
                if (take > 0) {
                    parts.push(bytes.subarray(payloadStart, payloadStart + take));
                    collected += take;
                }
                // ヘッドが IDAT の途中で切れている場合は、そこまでで判定する。
                if (available < size) break;
                if (collected >= PROBE_MAX_COMPRESSED_BYTES) break;
            } else if (type === CHUNK_IEND) {
                break;
            }
            const next = payloadStart + size + CHUNK_CRC_BYTES;
            if (!Number.isSafeInteger(next) || next <= offset) break;
            offset = next;
        }
        return parts;
    }

    /**
     * IDAT の先頭を、必要な行と必要なピクセル分だけ展開する。
     *
     * 展開結果は行ごとに先頭 `neededBytes` バイトだけを保持する。フィルタの
     * 左・上・左上はすべて同じ行内の前方バイト（または前の行の同じ位置）を
     * 参照するため、行頭のこの範囲だけでフィルタ解除できる。幅の広い画像でも
     * 保持する量とフィルタ解除のループが先頭ピクセル分に収まる。
     *
     * @param {Array<Uint8Array>} parts
     * @param {number} scanlineLength - フィルタ種別バイトを含む1行の長さ
     * @param {number} neededBytes - 1行あたりに残すピクセル列のバイト数
     * @param {number} rowsNeeded - 必要な行数
     * @returns {{data:Uint8Array, neededBytes:number}|null} - 足りなければ null
     */
    function inflatePrefixRows(parts, scanlineLength, neededBytes, rowsNeeded) {
        if (!hasPako() || scanlineLength <= 0 || neededBytes <= 0 || rowsNeeded <= 0) return null;
        const targetBytes = scanlineLength * rowsNeeded;
        // 各行はフィルタ種別バイト + 必要なピクセル列だけを残す。
        const keptRowLength = neededBytes + 1;
        const output = new Uint8Array(keptRowLength * rowsNeeded);
        let position = 0;
        const inflator = new globalObject.pako.Inflate({ chunkSize: PROBE_INFLATE_CHUNK_SIZE });
        inflator.onData = (chunk) => {
            if (position >= targetBytes) return;
            const part = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            let offset = 0;
            while (offset < part.length && position < targetBytes) {
                const row = Math.floor(position / scanlineLength);
                const column = position % scanlineLength;
                const take = Math.min(part.length - offset, scanlineLength - column, targetBytes - position);
                if (column < keptRowLength) {
                    const copyLength = Math.min(take, keptRowLength - column);
                    output.set(
                        part.subarray(offset, offset + copyLength),
                        row * keptRowLength + column,
                    );
                }
                position += take;
                offset += take;
            }
        };
        for (const part of parts) {
            for (let offset = 0; offset < part.length; offset += PROBE_INFLATE_SLICE_BYTES) {
                const slice = part.subarray(offset, offset + PROBE_INFLATE_SLICE_BYTES);
                try {
                    inflator.push(slice, false);
                } catch (_) {
                    return position >= targetBytes ? { data: output, neededBytes: keptRowLength } : null;
                }
                if (inflator.err) return position >= targetBytes ? { data: output, neededBytes: keptRowLength } : null;
                if (position >= targetBytes) return { data: output, neededBytes: keptRowLength };
            }
        }
        return position >= targetBytes ? { data: output, neededBytes: keptRowLength } : null;
    }

    /**
     * 展開済みの先頭行をフィルタ解除する。
     * @param {Uint8Array} decoded
     * @param {Object} layout
     * @param {number} rows
     * @returns {Array<Uint8Array>|null}
     */
    function unfilterPrefixRows(decoded, layout, rows, keptRowLength = null) {
        // keptRowLength はフィルタ種別バイトを含む、保持している1行の長さ。
        // 画素として読めるのはその後ろ（keptRowLength - 1 バイト）だけ。
        const stride = keptRowLength == null ? layout.rowBytes + 1 : keptRowLength;
        const rowBytes = keptRowLength == null ? layout.rowBytes : Math.max(0, keptRowLength - 1);
        const bpp = layout.bytesPerPixel;
        if (rowBytes <= 0 || decoded.length < rows * stride) return null;
        const result = [];
        let previous = new Uint8Array(rowBytes);
        for (let y = 0; y < rows; y += 1) {
            const start = y * stride;
            const filterType = decoded[start];
            if (!PNG_FILTER_TYPES.includes(filterType)) return null;
            const current = new Uint8Array(rowBytes);
            for (let index = 0; index < rowBytes; index += 1) {
                const raw = decoded[start + 1 + index];
                const left = index >= bpp ? current[index - bpp] : 0;
                const above = previous[index];
                const upperLeft = index >= bpp ? previous[index - bpp] : 0;
                let value = raw;
                if (filterType === 1) value = (raw + left) & 0xFF;
                else if (filterType === 2) value = (raw + above) & 0xFF;
                else if (filterType === 3) value = (raw + Math.floor((left + above) / 2)) & 0xFF;
                else if (filterType === 4) value = (raw + paeth(left, above, upperLeft)) & 0xFF;
                current[index] = value;
            }
            result.push(current);
            previous = current;
        }
        return result;
    }

    /**
     * 画素 LSB の stealth 署名だけを、既に取得済みのバイトから確認する（追補5 A'）。
     *
     * 全文抽出はしない。IDAT の先頭を署名＋長さフィールドのビットが揃う行数まで
     * 部分展開し、署名（stealth_pnginfo／stealth_pngcomp）と長さフィールドの
     * 妥当性だけを見る。判定できない場合は null を返し、呼び出し側は何もしない
     * （UI に痕跡を残さない）。
     *
     * 対象は非インターレース PNG で、抽出側が読めるレイアウト（alpha 付き、または
     * RGB 8bit）に限る。
     *
     * @param {ArrayBuffer|Uint8Array} input - 取得済みのヘッド範囲
     * @returns {{matched:boolean, signature:string, compressed:boolean, bitLength:number}|null}
     */
    function probeStealthSignature(input) {
        let bytes;
        try {
            bytes = toUint8Array(input);
        } catch (error) {
            return null;
        }
        if (bytes.length < PNG_SIGNATURE_LENGTH + 8 + IHDR_DATA_LENGTH) return null;
        for (let index = 0; index < PNG_SIGNATURE_LENGTH; index += 1) {
            if (bytes[index] !== PNG_SIGNATURE[index]) return null;
        }
        if (ascii(bytes.subarray(PNG_SIGNATURE_LENGTH + 4, PNG_SIGNATURE_LENGTH + 8)) !== CHUNK_IHDR) return null;
        const ihdr = PNG_SIGNATURE_LENGTH + 8;
        const width = readUint32(bytes, ihdr);
        const height = readUint32(bytes, ihdr + 4);
        const bitDepth = bytes[ihdr + 8];
        const colorType = bytes[ihdr + 9];
        const interlace = bytes[ihdr + 12];
        if (interlace !== 0) return null;
        // 抽出側（LAYOUTS）が読めるレイアウトだけを対象にする。alpha 付きは
        // 8/16bit、RGB は 8bit の 2:8。
        const colorEligible = colorType === 4 || colorType === 6 ||
            (colorType === 2 && bitDepth === 8);
        if (!colorEligible) return null;
        if (width === 0 || height === 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) return null;
        const layoutBase = LAYOUTS[`${colorType}:${bitDepth}`];
        if (!layoutBase) return null;
        const rowBytes = width * layoutBase.bytesPerPixel;
        if (!Number.isSafeInteger(rowBytes) || rowBytes > MAX_ROW_BYTES) return null;
        if (width * height > MAX_STEALTH_PIXELS) return null;
        const layout = { ...layoutBase, width, height, rowBytes };

        const parts = collectIdatPrefixParts(bytes);
        if (parts.length === 0) return null;
        // 署名と長さフィールドに必要なのは各列の先頭ピクセルだけ。行あたりの
        // 展開・フィルタ解除をここまでに抑える。
        const pixelsNeeded = Math.min(
            width,
            Math.floor((STEALTH_HEADER_BITS - 1) / Math.max(height, 1)) + 1
        );
        const neededBytes = Math.max(1, pixelsNeeded * layoutBase.pixelStride);
        const rowsNeeded = Math.min(height, MAX_STEALTH_HEADER_ROWS, STEALTH_HEADER_BITS);
        const scanlineLength = rowBytes + 1;
        const decoded = inflatePrefixRows(parts, scanlineLength, neededBytes, rowsNeeded);
        if (!decoded) return null;
        const rows = unfilterPrefixRows(decoded.data, layout, rowsNeeded, decoded.neededBytes);
        if (!rows) return null;

        for (const mode of layoutBase.candidates) {
            const header = readProbeHeader(rows, layout, width, height, mode, decoded.neededBytes);
            if (!header) return null;
            const signature = ascii(header.subarray(0, STEALTH_SIGNATURE_BITS / 8));
            const signatureInfo = STEALTH_SIGNATURES[signature];
            if (!signatureInfo || signatureInfo.mode !== mode) continue;
            const bitLength = readUint32(header, STEALTH_SIGNATURE_BITS / 8);
            // 長さフィールドの妥当性（バイト境界・上限・画素範囲）。
            // 長さ 0 の署名一致は中身が無いので候補にしない（バッジの偽陽性を避ける）。
            if ((bitLength & 7) !== 0) continue;
            if (bitLength === 0) continue;
            const byteLimit = signatureInfo.compressed ? MAX_STEALTH_COMPRESSED_BYTES : MAX_STEALTH_METADATA_BYTES;
            if (bitLength > byteLimit * 8) continue;
            // 容量はモード別の総ビット数で判定する。RGB は 1 画素 3 ビット
            // 使えるので、抽出側（makeCandidate の totalBits）と同じ上限になる。
            const totalBits = mode === 'RGB' ? width * height * 3 : width * height;
            if (STEALTH_HEADER_BITS + bitLength > totalBits) continue;
            return {
                matched: true,
                signature,
                mode: signatureInfo.mode,
                compressed: signatureInfo.compressed,
                bitLength,
            };
        }
        return null;
    }

    /**
     * 署名ヘッダのビットを、保持している行頭ピクセルから読む。
     * @param {Array<Uint8Array>} rows - フィルタ解除済みの行頭
     * @param {Object} layout
     * @param {number} width
     * @param {number} height
     * @param {string} mode - 'Alpha' | 'RGB'
     * @param {number} rowLength
     * @returns {Uint8Array|null}
     */
    function readProbeHeader(rows, layout, width, height, mode, rowLength) {
        const header = new Uint8Array(Math.ceil(STEALTH_HEADER_BITS / 8));
        const stride = layout.pixelStride;
        const alphaOffset = layout.offsets[layout.offsets.length - 1];
        for (let bit = 0; bit < STEALTH_HEADER_BITS; bit += 1) {
            let x;
            let y;
            let channelOffset;
            if (mode === 'RGB') {
                const pixelIndex = Math.floor(bit / 3);
                channelOffset = layout.offsets[bit % 3];
                x = Math.floor(pixelIndex / height);
                y = pixelIndex % height;
            } else {
                channelOffset = alphaOffset;
                x = Math.floor(bit / height);
                y = bit % height;
            }
            if (y >= rows.length || x >= width) return null;
            const index = x * stride + channelOffset;
            if (index >= rowLength) return null;
            if (rows[y][index] & 1) header[bit >>> 3] |= 1 << (7 - (bit & 7));
        }
        return header;
    }

    /**
     * 有効な UTF-8 が続く先頭のバイト数を返す（壊れた位置で打ち切る）。
     * @param {Uint8Array} bytes
     * @returns {number}
     */
    function utf8ValidPrefixLength(bytes) {
        let index = 0;
        while (index < bytes.length) {
            const byte = bytes[index];
            let continuation = 0;
            if (byte < 0x80) continuation = 0;
            else if (byte >= 0xc2 && byte <= 0xdf) continuation = 1;
            else if (byte >= 0xe0 && byte <= 0xef) continuation = 2;
            else if (byte >= 0xf0 && byte <= 0xf4) continuation = 3;
            else return index;
            if (index + continuation >= bytes.length) return index;
            for (let offset = 1; offset <= continuation; offset += 1) {
                if ((bytes[index + offset] & 0xc0) !== 0x80) return index;
            }
            // 先頭バイトごとの第 2 バイトの範囲（過長形式・サロゲート・
            // U+10FFFF 超を弾く）。ここを通すと、壊れた列を有効な本文として
            // 復号してしまう。
            const second = bytes[index + 1];
            if (byte === 0xe0 && second < 0xa0) return index;
            if (byte === 0xed && second > 0x9f) return index;
            if (byte === 0xf0 && second < 0x90) return index;
            if (byte === 0xf4 && second > 0x8f) return index;
            index += continuation + 1;
        }
        return index;
    }

    const MAX_SALVAGED_FIELDS = 20;
    const MAX_SALVAGED_FIELD_LENGTH = 4096;

    function readJsonStringEnd(text, start) {
        let index = start + 1;
        while (index < text.length) {
            if (text[index] === '\\') { index += 2; continue; }
            if (text[index] === '"') return index;
            index += 1;
        }
        return -1;
    }

    function readJsonValueEnd(text, start) {
        const first = text[start];
        if (first === '"') {
            const end = readJsonStringEnd(text, start);
            return end < 0 ? -1 : end + 1;
        }
        if (first === '{' || first === '[') {
            let depth = 0;
            let index = start;
            while (index < text.length) {
                const character = text[index];
                if (character === '"') {
                    const end = readJsonStringEnd(text, index);
                    if (end < 0) return -1;
                    index = end + 1;
                    continue;
                }
                if (character === '{' || character === '[') depth += 1;
                else if (character === '}' || character === ']') {
                    depth -= 1;
                    if (depth === 0) return index + 1;
                }
                index += 1;
            }
            return -1;
        }
        let index = start;
        while (index < text.length && !/[\s,}\]]/.test(text[index])) index += 1;
        // 区切りが無いまま接頭辞が終わっている = 値が途中で切れている。
        // `{"steps":2` を確定値として返さない（実際は 28 かもしれない）。
        if (index >= text.length) return -1;
        return index > start ? index : -1;
    }

    /**
     * 部分復号の接頭辞から、値が閉じているトップレベルのフィールドだけを取り出す。
     * 閉じていないフィールドは「読めた」と見せない。
     * @param {string} text
     * @returns {Array<{key:string, value:string}>}
     */
    function extractClosedJsonFields(text) {
        const fields = [];
        if (typeof text !== 'string' || text.length === 0) return fields;
        let depth = 0;
        let index = 0;
        while (index < text.length && fields.length < MAX_SALVAGED_FIELDS) {
            const character = text[index];
            if (character === '"') {
                const end = readJsonStringEnd(text, index);
                if (end < 0) break;
                const key = text.slice(index + 1, end);
                // 壊れた接尾辞から拾ったノイズを鍵として扱わない。
                const looksLikeKey = /^[A-Za-z0-9_. -]{1,64}$/.test(key) &&
                    !fields.some(entry => entry.key === key);
                let cursor = end + 1;
                while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
                if (depth === 1 && looksLikeKey && text[cursor] === ':') {
                    const valueStart = (() => {
                        let position = cursor + 1;
                        while (position < text.length && /\s/.test(text[position])) position += 1;
                        return position;
                    })();
                    const valueEnd = readJsonValueEnd(text, valueStart);
                    if (valueEnd > valueStart) {
                        const raw = text.slice(valueStart, valueEnd);
                        let value = raw;
                        if (raw.startsWith('"')) {
                            try { value = JSON.parse(raw); } catch (_) { value = raw.slice(1, -1); }
                        } else if (raw.length <= MAX_SALVAGED_FIELD_LENGTH) {
                            value = raw;
                        }
                        if (typeof value === 'string' && value.length <= MAX_SALVAGED_FIELD_LENGTH) {
                            fields.push({ key, value });
                        }
                    }
                }
                index = end + 1;
                continue;
            }
            if (character === '{' || character === '[') { depth += 1; index += 1; continue; }
            if (character === '}' || character === ']') { depth = Math.max(0, depth - 1); index += 1; continue; }
            index += 1;
        }
        return fields;
    }

    /**
     * 署名が一致した候補を部分復号する（明示操作の走査だけで使う）。
     * @param {Object} candidate
     * @param {number} offset
     * @returns {{state:'partial'|'undecodable', text:string, bytes:number,
     *   fields:Array<{key:string,value:string}>}}
     */
    function salvageStealthCandidate(candidate, offset) {
        let output = candidate.payload || new Uint8Array(0);
        if (candidate.compressed) {
            const inflated = inflateStealthPayloadDetailed(output, offset, STEALTH_SALVAGE_CHUNK_SIZE);
            output = inflated.bytes;
        }
        const length = utf8ValidPrefixLength(output);
        const prefix = length > 0 ? output.subarray(0, length) : new Uint8Array(0);
        const text = prefix.length > 0 ? decodeUtf8(prefix) : '';
        if (prefix.length === 0) {
            return { state: 'undecodable', text: '', bytes: 0, fields: [] };
        }
        return { state: 'partial', text, bytes: prefix.length, fields: extractClosedJsonFields(text) };
    }

    /**
     * 復号状態ごとのメタデータキー。部分復号・復号不能は、その状態をキーに残す。
     * @param {string} mode
     * @param {string} state
     * @returns {string}
     */
    function stealthResultKey(mode, state) {
        const base = `Stealth PNG Info (${mode})`;
        if (state === 'partial') return `${base} · partial`;
        if (state === 'undecodable') return `${base} · undecodable`;
        return base;
    }

    function decodeStealthCandidate(candidate, collector, offset) {
        try {
            let bytes = candidate.payload;
            if (candidate.compressed) {
                bytes = inflateStealthPayload(bytes, offset);
                if (!(bytes instanceof Uint8Array)) throw new Error('gzip decoding failed');
            }
            const value = decodeUtf8Strict(bytes);
            return {
                key: stealthResultKey(candidate.mode, 'full'),
                value,
                state: 'full',
                recoveredBytes: bytes.length,
            };
        } catch (error) {
            if (error instanceof PngScannerDependencyError || error instanceof PngResourceLimitError) throw error;
            collector.add({ category: 'stealth-candidate-rejected', candidate: candidate.mode, offset, detail: 'strict UTF-8 or gzip decoding failed' });
            return null;
        }
    }

    function allCandidatesRejected(candidates) {
        return candidates.length > 0 && candidates.every((candidate) => candidate.state === 'REJECTED');
    }

    function releaseCandidates(candidates, offset, keepCandidate = null) {
        for (const candidate of candidates) {
            if (candidate !== keepCandidate && !candidate.released) {
                candidate.released = true;
                candidate.payload = null;
                candidate.observedPayload = null;
                candidate.header = new Uint8Array(0);
                candidate.releaseDiagnosticPending = true;
                candidate.releaseDiagnosticOffset = offset;
            }
            candidate.pendingBits = null;
            candidate.pendingSeen = null;
        }
    }

    function flushCandidateReleaseDiagnostics(candidates, collector, keepResult) {
        for (const candidate of candidates) {
            if (!candidate.releaseDiagnosticPending ||
                (keepResult && candidate.result === keepResult) ||
                candidate.releaseDiagnosticEmitted) continue;
            candidate.releaseDiagnosticEmitted = true;
            collector.add({
                category: 'candidate-release',
                candidate: candidate.mode,
                offset: candidate.releaseDiagnosticOffset,
            });
        }
    }

    class RowAssembler {
        constructor(layout, candidates, collector, onRowComplete = null) {
            this.layout = layout;
            this.candidates = candidates;
            this.collector = collector;
            this.onRowComplete = onRowComplete;
            this.previous = new Uint8Array(layout.rowBytes);
            this.scanline = new Uint8Array(layout.rowBytes + 1);
            this.current = new Uint8Array(layout.rowBytes);
            this.scanlineOffset = 0;
            this.rowsCompleted = 0;
            this.decodedBytes = 0;
            this.stopped = false;
        }

        consume(output, absoluteOffset) {
            if (this.stopped) return;
            for (let index = 0; index < output.length; index += 1) {
                if (this.stopped) return;
                if (this.rowsCompleted >= this.layout.height) {
                    throw new PngStructuralError(
                        'PNG IDAT has excess decoded scanlines.',
                        absoluteOffset,
                    );
                }
                this.scanline[this.scanlineOffset] = output[index];
                this.scanlineOffset += 1;
                this.decodedBytes += 1;
                if (this.decodedBytes > this.layout.height * (this.layout.rowBytes + 1)) {
                    throw new PngStructuralError(
                        'PNG IDAT decoded byte count exceeds IHDR expectation.',
                        absoluteOffset,
                    );
                }
                if (this.scanlineOffset === this.scanline.length) {
                    this.finishRow(absoluteOffset);
                    this.scanlineOffset = 0;
                }
            }
        }

        finishRow(absoluteOffset) {
            const filterType = this.scanline[0];
            if (!PNG_FILTER_TYPES.includes(filterType)) throw new PngStructuralError(`Unsupported PNG filter type: ${filterType}`);
            if (this.candidates.length === 0) {
                this.rowsCompleted += 1;
                if (this.onRowComplete) this.onRowComplete(absoluteOffset);
                return;
            }
            const bpp = this.layout.bytesPerPixel;
            for (let index = 0; index < this.layout.rowBytes; index += 1) {
                const raw = this.scanline[index + 1];
                const left = index >= bpp ? this.current[index - bpp] : 0;
                const above = this.previous[index];
                const upperLeft = index >= bpp ? this.previous[index - bpp] : 0;
                let value = raw;
                if (filterType === 1) value = (raw + left) & 0xFF;
                else if (filterType === 2) value = (raw + above) & 0xFF;
                else if (filterType === 3) value = (raw + Math.floor((left + above) / 2)) & 0xFF;
                else if (filterType === 4) value = (raw + paeth(left, above, upperLeft)) & 0xFF;
                this.current[index] = value;
            }
            this.processRow(absoluteOffset);
            const oldPrevious = this.previous;
            this.previous = this.current;
            this.current = oldPrevious;
            this.current.fill(0);
            this.rowsCompleted += 1;
            if (this.onRowComplete) this.onRowComplete(absoluteOffset);
        }

        processRow(absoluteOffset) {
            if (this.candidates.length === 0) return;
            const { width, height, pixelStride, offsets } = this.layout;
            const rgbCandidate = this.candidates.find((candidate) => candidate.mode === 'RGB' && !candidate.released);
            const alphaCandidate = this.candidates.find((candidate) => candidate.mode === 'Alpha' && !candidate.released);
            for (let x = 0; x < width; x += 1) {
                const y = this.rowsCompleted;
                const pixelOffset = x * pixelStride;
                if (rgbCandidate && rgbCandidate.state !== 'REJECTED') {
                    for (let channel = 0; channel < 3; channel += 1) {
                        const pixelIndex = x * height + y;
                        setCandidateBit(rgbCandidate, pixelIndex * 3 + channel, this.current[pixelOffset + offsets[channel]] & 1, this.collector, absoluteOffset);
                    }
                }
                if (alphaCandidate && alphaCandidate.state !== 'REJECTED') {
                    const alphaOffset = offsets[offsets.length - 1];
                    setCandidateBit(alphaCandidate, x * height + y, this.current[pixelOffset + alphaOffset] & 1, this.collector, absoluteOffset);
                }
            }
        }
    }

    class DecodedRowValidator {
        constructor(layout) {
            this.layout = layout;
            this.passIndex = 0;
            this.currentRowBytes = 0;
            this.rowsRemaining = 0;
            this.rowOffset = 0;
            this.rowsCompleted = 0;
            this.decodedBytes = 0;
            this.advancePass();
        }

        advancePass() {
            if (this.passIndex >= this.layout.passes.length) return;
            const pass = this.layout.passes[this.passIndex];
            this.currentRowBytes = pass.rowBytes;
            this.rowsRemaining = pass.height;
        }

        consume(output, absoluteOffset) {
            for (let index = 0; index < output.length; index += 1) {
                if (this.passIndex >= this.layout.passes.length ||
                    this.decodedBytes >= this.layout.expectedDecodedBytes) {
                    throw new PngStructuralError('PNG IDAT has excess decoded bytes.', absoluteOffset);
                }
                if (this.rowOffset === 0 && !PNG_FILTER_TYPES.includes(output[index])) {
                    throw new PngStructuralError(
                        `Unsupported PNG filter type: ${output[index]}`,
                        absoluteOffset,
                    );
                }
                this.rowOffset += 1;
                this.decodedBytes += 1;
                if (this.rowOffset !== this.currentRowBytes + 1) continue;
                this.rowOffset = 0;
                this.rowsCompleted += 1;
                this.rowsRemaining -= 1;
                if (this.rowsRemaining === 0) {
                    this.passIndex += 1;
                    this.advancePass();
                }
            }
        }

        assertComplete() {
            if (this.passIndex !== this.layout.passes.length || this.rowOffset !== 0 ||
                this.decodedBytes !== this.layout.expectedDecodedBytes) {
                throw new PngStructuralError('PNG IDAT decoded size does not match IHDR.');
            }
        }
    }

    function parseTextChunk(type, data, offset, collector, metadata) {
        if (data.length > MAX_TEXT_CHUNK_BYTES) {
            addTextDiagnostic(collector, type, offset, 'text chunk input exceeds limit', null, 'MAX_TEXT_CHUNK_BYTES', data.length);
            return;
        }
        if (type === CHUNK_TEXT) parseTtext(data, offset, collector, metadata);
        else parseItxt(data, offset, collector, metadata);
    }

    function parseTtext(data, offset, collector, metadata) {
        const separator = findZero(data, 0);
        if (separator <= 0 || separator > 79) {
            addTextDiagnostic(collector, CHUNK_TEXT, offset, 'invalid tEXt keyword grammar');
            return;
        }
        const keywordBytes = data.subarray(0, separator);
        for (const byte of keywordBytes) {
            if (byte < 0x20 || (byte > 0x7E && byte < 0xA1)) {
                addTextDiagnostic(collector, CHUNK_TEXT, offset, 'invalid Latin-1 keyword');
                return;
            }
        }
        const keyword = decodeLatin1(keywordBytes);
        if (!isSafeKeyword(keyword)) {
            addTextDiagnostic(collector, CHUNK_TEXT, offset, 'dangerous keyword rejected');
            return;
        }
        const text = decodeLatin1(data.subarray(separator + 1));
        metadata[keyword] = text;
    }

    function parseItxt(data, offset, collector, metadata) {
        const keywordEnd = findZero(data, 0);
        if (keywordEnd <= 0 || keywordEnd > 79) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'invalid iTXt keyword grammar');
            return;
        }
        const keywordBytes = data.subarray(0, keywordEnd);
        for (const byte of keywordBytes) {
            if (byte < 0x20 || (byte > 0x7E && byte < 0xA1)) {
                addTextDiagnostic(collector, CHUNK_ITXT, offset, 'invalid Latin-1 keyword');
                return;
            }
        }
        const keyword = decodeLatin1(keywordBytes);
        let cursor = keywordEnd + 1;
        if (cursor + 2 > data.length) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'iTXt flag or method is missing', keyword);
            return;
        }
        const compressionFlag = data[cursor];
        const compressionMethod = data[cursor + 1];
        cursor += 2;
        if (compressionFlag !== 0 && compressionFlag !== 1) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'unsupported iTXt compression flag', keyword, null, compressionFlag);
            return;
        }
        if (compressionMethod !== 0) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'unsupported iTXt compression method', keyword, null, compressionMethod);
            return;
        }
        const languageEnd = findZero(data, cursor);
        if (languageEnd < 0) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'iTXt language separator is missing', keyword);
            return;
        }
        try {
            const language = decodeUtf8Strict(data.subarray(cursor, languageEnd));
            if (!/^[A-Za-z0-9-]*$/.test(language)) {
                addTextDiagnostic(collector, CHUNK_ITXT, offset, 'iTXt language syntax is invalid', keyword);
                return;
            }
        } catch (error) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'iTXt language is not strict UTF-8', keyword);
            return;
        }
        cursor = languageEnd + 1;
        const translatedEnd = findZero(data, cursor);
        if (translatedEnd < 0) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'iTXt translated-keyword separator is missing', keyword);
            return;
        }
        try {
            decodeUtf8Strict(data.subarray(cursor, translatedEnd));
        } catch (error) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'iTXt translated keyword is not strict UTF-8', keyword);
            return;
        }
        cursor = translatedEnd + 1;
        if (!isSafeKeyword(keyword)) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'dangerous keyword rejected');
            return;
        }
        const textBytes = data.subarray(cursor);
        const text = compressionFlag === 0
            ? decodeUncompressedItxt(textBytes, offset, keyword, collector)
            : inflateItxt(textBytes, offset, keyword, collector);
        if (text !== null) metadata[keyword] = text;
    }

    function addZtxtResourceDiagnostic(collector, offset, limit, observed, keyword) {
        const entry = { category: 'resource-limit', chunkType: CHUNK_ZTXT, offset, limit, observed };
        if (keyword && isSafeKeyword(keyword)) entry.keyword = keyword;
        collector.add(entry);
    }

    function isValidZtxtKeywordBytes(bytes) {
        for (const byte of bytes) {
            if (byte < 0x20 || (byte > 0x7E && byte < 0xA1)) return false;
        }
        return true;
    }

    function inflateZtxt(bytes, offset, keyword, collector) {
        if (!hasPako()) throw new PngScannerDependencyError('PNG scanner requires pako.Inflate for zTXt.');
        let outputSize = 0;
        let overflow = false;
        const outputParts = [];
        const inflator = new globalObject.pako.Inflate({ chunkSize: TEXT_INFLATE_CHUNK_SIZE });
        inflator.onData = (chunk) => {
            const part = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            outputSize += part.length;
            if (outputSize > MAX_TEXT_CHUNK_BYTES) {
                overflow = true;
                return;
            }
            outputParts.push(part.slice());
        };
        inflator.onEnd = function onZtxtInflateEnd(status) {
            this.err = status;
            this.msg = this.strm && this.strm.msg ? this.strm.msg : '';
        };
        let inputOffset = 0;
        let pushed = true;
        do {
            const end = Math.min(bytes.length, inputOffset + MAX_IDAT_INFLATE_PUSH_BYTES);
            pushed = inflator.push(bytes.subarray(inputOffset, end), end >= bytes.length);
            inputOffset = end;
            if (overflow || !pushed || inflator.err !== 0) break;
        } while (inputOffset < bytes.length);

        if (overflow) {
            addZtxtResourceDiagnostic(collector, offset, 'MAX_TEXT_CHUNK_BYTES', outputSize, keyword);
            return null;
        }
        if (!pushed || inflator.err !== 0 || !inflator.ended) {
            addTextDiagnostic(collector, CHUNK_ZTXT, offset, 'compressed zTXt stream is invalid', keyword);
            return null;
        }
        const output = new Uint8Array(outputSize);
        let cursor = 0;
        for (const part of outputParts) {
            output.set(part, cursor);
            cursor += part.length;
        }
        return output;
    }

    function parseZtxt(data, offset, collector, metadata) {
        const separator = findZero(data, 0);
        if (separator <= 0 || separator > 79) {
            addTextDiagnostic(collector, CHUNK_ZTXT, offset, 'invalid zTXt keyword grammar');
            return;
        }
        const keywordBytes = data.subarray(0, separator);
        if (!isValidZtxtKeywordBytes(keywordBytes)) {
            addTextDiagnostic(collector, CHUNK_ZTXT, offset, 'invalid Latin-1 keyword');
            return;
        }
        const keyword = decodeLatin1(keywordBytes);
        if (!isSafeKeyword(keyword) || !ZTXT_ALLOWED_KEYWORDS.has(keyword)) return;
        if (metadata[keyword] !== undefined) return;
        if (separator + 2 > data.length) {
            addTextDiagnostic(collector, CHUNK_ZTXT, offset, 'zTXt compression method is missing', keyword);
            return;
        }
        const compressionMethod = data[separator + 1];
        if (compressionMethod !== 0) {
            addTextDiagnostic(collector, CHUNK_ZTXT, offset, 'unsupported zTXt compression method', keyword, null, compressionMethod);
            return;
        }
        const compressedBytes = data.subarray(separator + 2);
        if (compressedBytes.length > MAX_ZTXT_COMPRESSED_BYTES) {
            addZtxtResourceDiagnostic(collector, offset, 'MAX_ZTXT_COMPRESSED_BYTES', compressedBytes.length, keyword);
            return;
        }
        const output = inflateZtxt(compressedBytes, offset, keyword, collector);
        if (output === null) return;
        metadata[keyword] = decodeLatin1(output);
    }

    function decodeUncompressedItxt(bytes, offset, keyword, collector) {
        try {
            return decodeUtf8Strict(bytes);
        } catch (error) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'iTXt text is not strict UTF-8', keyword);
            return null;
        }
    }

    function inflateItxt(bytes, offset, keyword, collector) {
        if (!hasPako()) throw new PngScannerDependencyError('PNG scanner requires pako.Inflate for compressed iTXt.');
        let outputSize = 0;
        let overflow = false;
        const outputParts = [];
        const inflator = new globalObject.pako.Inflate({ chunkSize: TEXT_INFLATE_CHUNK_SIZE });
        inflator.onData = (chunk) => {
            const part = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            outputSize += part.length;
            if (outputSize > MAX_TEXT_CHUNK_BYTES) {
                overflow = true;
                return;
            }
            outputParts.push(part.slice());
        };
        inflator.onEnd = function onTextInflateEnd(status) {
            this.err = status;
            this.msg = this.strm && this.strm.msg ? this.strm.msg : '';
        };
        const pushed = inflator.push(bytes, true);
        if (!pushed || inflator.err !== 0 || !inflator.ended || overflow) {
            addTextDiagnostic(
                collector,
                CHUNK_ITXT,
                offset,
                overflow ? 'compressed iTXt output exceeds limit' : 'compressed iTXt stream is invalid',
                keyword,
                overflow ? 'MAX_TEXT_CHUNK_BYTES' : null,
                outputSize,
            );
            return null;
        }
        const output = new Uint8Array(outputSize);
        let cursor = 0;
        for (const part of outputParts) {
            output.set(part, cursor);
            cursor += part.length;
        }
        try {
            return decodeUtf8Strict(output);
        } catch (error) {
            addTextDiagnostic(collector, CHUNK_ITXT, offset, 'compressed iTXt text is not strict UTF-8', keyword);
            return null;
        }
    }

    function createInflate(rowAssembler, offsetProvider) {
        if (!hasPako()) throw new PngScannerDependencyError('PNG scanner requires pako.Inflate for IDAT.');
        const inflator = new globalObject.pako.Inflate({ chunkSize: MAX_IDAT_INFLATE_PUSH_BYTES });
        inflator.onData = (chunk) => {
            if (!rowAssembler) return;
            const output = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            rowAssembler.consume(output, offsetProvider());
        };
        inflator.onEnd = function onIdatEnd(status) {
            this.err = status;
            this.msg = this.strm && this.strm.msg ? this.strm.msg : '';
        };
        return inflator;
    }

    class PngChunkScanner {
        constructor(options) {
            this.options = options || {};
            this.debugEnabled = this.options.debugAllDetections === true;
            // 通常メタデータによる Stealth 抑制をバイパスする（オンデマンド判定用）。
            // debug とは独立で、担体情報の収集は有効にしない。
            this.forceStealth = this.options.forceStealth === true;
            // 部分復号（サルベージ）は明示操作の走査だけで試す。
            this.salvageEnabled = this.options.salvage === true;
            // 走査範囲の上限。呼び出し側が広げた値を渡せる（既定は現行定数）。
            this.maxTrailingBytes = Number.isFinite(this.options.maxTrailingBytes) &&
                this.options.maxTrailingBytes >= 0
                ? this.options.maxTrailingBytes
                : MAX_TRAILING_BYTES;
            this.maxExifChunkBytes = Number.isFinite(this.options.maxExifChunkBytes) &&
                this.options.maxExifChunkBytes >= 0
                ? this.options.maxExifChunkBytes
                : MAX_EXIF_CHUNK_PREFIX_BYTES;
            this.limitReason = null;
            this.debugCarriers = this.debugEnabled ? [] : null;
            this.collector = new DiagnosticCollector();
            this.metadata = Object.create(null);
            this.state = 'SIGNATURE';
            this.signature = new Uint8Array(PNG_SIGNATURE_LENGTH);
            this.signatureOffset = 0;
            this.field = null;
            this.fieldOffset = 0;
            this.offset = 0;
            this.currentChunkOffset = 0;
            this.currentLength = 0;
            this.currentTypeBytes = null;
            this.currentType = null;
            this.currentData = null;
            this.currentDataOffset = 0;
            this.currentCrcState = null;
            this.ihdr = null;
            this.plteSeen = false;
            this.plteEntryCount = null;
            this.layout = null;
            this.structureLayout = null;
            this.rowAssembler = null;
            this.idatStructureValidator = null;
            this.idatInflate = null;
            this.idatChunkOffset = null;
            this.idatSeen = false;
            this.idatEnded = false;
            this.idatOpen = false;
            this.iendSeen = false;
            this.stealthStopped = false;
            this.stealthSuppressedByNormalMetadata = false;
            this.idatFramingOnly = false;
            this.analysisEndReason = null;
            this.candidates = [];
            this.stealthResult = null;
            this.stealthInfo = null;
            this.metadataChunkIncomplete = false;
            this.metadataPartial = false;
            this.fatalError = null;
        }

        checkAbort() {
            if (this.options.signal && this.options.signal.aborted) throw createAbortError('PNG scan aborted.');
        }

        feed(input) {
            this.checkAbort();
            const bytes = toUint8Array(input);
            const startedDone = this.state === 'DONE';
            let cursor = 0;
            while (cursor < bytes.length && this.state !== 'DONE') {
                this.checkAbort();
                if (this.state === 'SIGNATURE') cursor += this.consumeSignature(bytes, cursor);
                else if (this.state === 'CHUNK_LENGTH') cursor += this.consumeFixed(bytes, cursor, CHUNK_LENGTH_BYTES, 'CHUNK_TYPE');
                else if (this.state === 'CHUNK_TYPE') cursor += this.consumeType(bytes, cursor);
                else if (this.state === 'CHUNK_DATA') cursor += this.consumeData(bytes, cursor);
                else if (this.state === 'CHUNK_CRC') cursor += this.consumeFixed(bytes, cursor, CHUNK_CRC_BYTES, 'CHUNK_COMPLETE');
                else throw new PngStructuralError(`Unknown PNG parser state: ${this.state}`);
            }
            if (!startedDone && this.state === 'DONE' && cursor < bytes.length) {
                this.scanTrailingBytes(bytes.subarray(cursor), this.offset);
            }
        }

        consumeSignature(bytes, cursor) {
            const amount = Math.min(bytes.length - cursor, PNG_SIGNATURE_LENGTH - this.signatureOffset);
            this.signature.set(bytes.subarray(cursor, cursor + amount), this.signatureOffset);
            this.signatureOffset += amount;
            this.offset += amount;
            if (this.signatureOffset === PNG_SIGNATURE_LENGTH) {
                if (!bytesEqual(this.signature, PNG_SIGNATURE)) throw new PngStructuralError('Invalid PNG signature.');
                this.state = 'CHUNK_LENGTH';
            }
            return amount;
        }

        consumeFixed(bytes, cursor, length, nextState) {
            if (!this.field) {
                this.field = new Uint8Array(length);
                this.fieldOffset = 0;
            }
            const amount = Math.min(bytes.length - cursor, length - this.fieldOffset);
            this.field.set(bytes.subarray(cursor, cursor + amount), this.fieldOffset);
            this.fieldOffset += amount;
            this.offset += amount;
            if (this.fieldOffset === length) {
                const completed = this.field;
                this.field = null;
                this.fieldOffset = 0;
                if (nextState === 'CHUNK_TYPE') this.beginChunk(completed);
                else if (nextState === 'CHUNK_COMPLETE') this.completeChunk(completed);
                else this.state = nextState;
            }
            return amount;
        }

        beginChunk(lengthBytes) {
            this.currentChunkOffset = this.offset - CHUNK_LENGTH_BYTES;
            this.currentLength = readUint32(lengthBytes, 0);
            this.currentData = null;
            this.currentDataOffset = 0;
            this.zTxtState = null;
            this.state = 'CHUNK_TYPE';
            this.field = new Uint8Array(CHUNK_TYPE_BYTES);
            this.fieldOffset = 0;
        }

        consumeType(bytes, cursor) {
            const amount = Math.min(bytes.length - cursor, CHUNK_TYPE_BYTES - this.fieldOffset);
            this.field.set(bytes.subarray(cursor, cursor + amount), this.fieldOffset);
            this.fieldOffset += amount;
            this.offset += amount;
            if (this.fieldOffset !== CHUNK_TYPE_BYTES) return amount;
            this.currentTypeBytes = this.field;
            this.currentType = ascii(this.currentTypeBytes);
            this.field = null;
            this.fieldOffset = 0;
            this.prepareChunk();
            this.state = 'CHUNK_DATA';
            if (this.currentLength === 0) {
                this.state = 'CHUNK_CRC';
                this.field = new Uint8Array(CHUNK_CRC_BYTES);
                this.fieldOffset = 0;
            }
            return amount;
        }

        prepareChunk() {
            if (!this.currentTypeBytes.every(isChunkTypeByte)) throw new PngStructuralError('PNG chunk type contains a non-letter byte.');
            if (this.iendSeen) throw new PngStructuralError('PNG chunk appeared after IEND.');
            if (!this.ihdr && this.currentType !== CHUNK_IHDR) throw new PngStructuralError('IHDR must be the first PNG chunk.');
            if (isCriticalType(this.currentTypeBytes) && ![CHUNK_IHDR, CHUNK_PLTE, CHUNK_IDAT, CHUNK_IEND].includes(this.currentType)) {
                throw new PngStructuralError(`Unknown critical PNG chunk: ${this.currentType}`);
            }
            if (this.currentType === CHUNK_IHDR) {
                if (this.ihdr || this.currentChunkOffset !== PNG_SIGNATURE_LENGTH || this.currentLength !== IHDR_DATA_LENGTH) {
                    throw new PngStructuralError('PNG IHDR framing or order is invalid.');
                }
                this.currentData = new Uint8Array(IHDR_DATA_LENGTH);
            } else if (this.currentType === CHUNK_IEND) {
                if (!this.ihdr || this.iendSeen || this.currentLength !== IEND_DATA_LENGTH || !this.idatSeen ||
                    (this.ihdr.colorType === 3 && !this.plteSeen)) {
                    throw new PngStructuralError('PNG IEND framing or order is invalid.');
                }
            } else if (this.currentType === CHUNK_PLTE) {
                if (this.ihdr && (this.ihdr.colorType === 0 || this.ihdr.colorType === 4)) {
                    throw new PngStructuralError('PNG PLTE is invalid for grayscale color types.');
                }
                if (this.plteSeen || this.idatSeen || this.currentChunkOffset < PNG_SIGNATURE_LENGTH ||
                    this.currentLength < MIN_PLTE_ENTRIES * PLTE_ENTRY_BYTES ||
                    this.currentLength > MAX_PLTE_ENTRIES * PLTE_ENTRY_BYTES ||
                    this.currentLength % PLTE_ENTRY_BYTES !== 0) {
                    throw new PngStructuralError('PNG PLTE framing or order is invalid.');
                }
                const entryCount = this.currentLength / PLTE_ENTRY_BYTES;
                if (this.ihdr.colorType === 3 &&
                    entryCount > PNG_PALETTE_MAX_ENTRIES[this.ihdr.bitDepth]) {
                    throw new PngStructuralError('PNG PLTE has too many entries for indexed color.');
                }
                this.plteSeen = true;
                this.plteEntryCount = entryCount;
            } else if (this.currentType === CHUNK_IDAT) {
                if (!this.ihdr || this.idatEnded || (this.ihdr.colorType === 3 && !this.plteSeen)) {
                    throw new PngStructuralError('PNG IDAT framing or order is invalid.');
                }
                this.idatSeen = true;
                this.idatOpen = true;
                this.idatChunkOffset = this.currentChunkOffset;
                this.ensureIdatProcessor();
            } else if (this.currentType === CHUNK_TEXT || this.currentType === CHUNK_ITXT) {
                if (this.currentLength <= MAX_TEXT_CHUNK_BYTES) this.currentData = new Uint8Array(this.currentLength);
                else {
                    this.currentData = null;
                    addTextDiagnostic(this.collector, this.currentType, this.currentChunkOffset, 'text chunk input exceeds limit', null, 'MAX_TEXT_CHUNK_BYTES', this.currentLength);
                }
            } else if (this.currentType === CHUNK_ZTXT) {
                this.currentData = null;
                this.zTxtState = {
                    preview: new Uint8Array(Math.min(this.currentLength, ZTXT_PREVIEW_BYTES)),
                    previewLength: 0,
                    decided: false,
                    allowed: false,
                    skip: false,
                    keyword: null,
                };
            } else if (this.currentType === CHUNK_EXIF) {
                if (this.currentLength > MAX_EXIF_CAPTURE_BYTES) {
                    // 確保量は宣言長ではなく上限で決める。
                    throw new PngResourceLimitError('MAX_EXIF_CAPTURE_BYTES', this.currentLength, this.currentChunkOffset);
                }
                const captureBytes = Math.min(this.currentLength, this.maxExifChunkBytes);
                if (this.currentLength > captureBytes) this.noteLimit('png-exif-prefix-limit');
                this.currentData = new Uint8Array(captureBytes);
            }
            if (this.currentType !== CHUNK_IDAT && this.idatOpen) this.finishIdat();
            this.currentCrcState = globalObject.createCrc32State();
            if (this.currentCrcState) {
                this.currentCrcState = globalObject.updateCrc32(this.currentCrcState, this.currentTypeBytes);
            }
        }

        ensureIdatProcessor() {
            if (this.idatFramingOnly) {
                this.idatInflate = null;
                this.rowAssembler = null;
                this.idatStructureValidator = null;
                return;
            }
            if (!this.idatInflate) {
                this.rowAssembler = this.layout
                    ? new RowAssembler(
                        this.layout,
                        this.stealthStopped ? [] : this.candidates,
                        this.collector,
                        () => {
                            this.checkStealthStop();
                        },
                    )
                    : null;
                this.idatStructureValidator = this.layout
                    ? null
                    : new DecodedRowValidator(this.structureLayout);
                this.idatInflate = createInflate(
                    this.rowAssembler || this.idatStructureValidator,
                    () => this.idatChunkOffset,
                );
            }
        }

        consumeData(bytes, cursor) {
            const remaining = this.currentLength - this.currentDataOffset;
            const idatNeedsProcessing = this.currentType === CHUNK_IDAT;
            let amount = Math.min(
                bytes.length - cursor,
                remaining,
                idatNeedsProcessing ? MAX_IDAT_INFLATE_PUSH_BYTES : remaining,
            );
            if (this.currentType === CHUNK_ZTXT && this.zTxtState && !this.zTxtState.decided) {
                amount = Math.min(amount, this.zTxtState.preview.length - this.zTxtState.previewLength);
            }
            const slice = bytes.subarray(cursor, cursor + amount);
            if (this.currentCrcState) {
                this.currentCrcState = globalObject.updateCrc32(this.currentCrcState, slice);
            }
            if (this.currentType === CHUNK_ZTXT) {
                this.consumeZtxt(slice);
            } else if (this.currentData && this.currentType !== CHUNK_IDAT && this.currentDataOffset < this.currentData.length) {
                const copyLength = Math.min(amount, this.currentData.length - this.currentDataOffset);
                this.currentData.set(slice.subarray(0, copyLength), this.currentDataOffset);
            }
            if (this.currentType === CHUNK_IDAT && this.idatInflate && !this.idatFramingOnly) {
                const inflator = this.idatInflate;
                if (inflator.ended) {
                    throw new PngStructuralError(
                        'PNG IDAT contains data after the zlib stream ended.',
                        this.idatChunkOffset,
                    );
                }
                const pushed = inflator.push(slice, false);
                if (!this.idatFramingOnly && (!pushed || inflator.err !== 0)) {
                    throw new PngStructuralError('PNG IDAT zlib stream is invalid.', this.idatChunkOffset);
                }
                if (!this.idatFramingOnly && inflator.ended && inflator.strm && inflator.strm.avail_in > 0) {
                    throw new PngStructuralError(
                        'PNG IDAT contains data after the zlib stream ended.',
                        this.idatChunkOffset,
                    );
                }
                this.checkStealthStop();
                if (this.idatFramingOnly) {
                    if (this.rowAssembler) this.rowAssembler.stopped = true;
                    this.idatInflate = null;
                    this.rowAssembler = null;
                    this.idatStructureValidator = null;
                }
            }
            this.currentDataOffset += amount;
            this.offset += amount;
            if (this.currentDataOffset === this.currentLength) {
                this.state = 'CHUNK_CRC';
                this.field = new Uint8Array(CHUNK_CRC_BYTES);
                this.fieldOffset = 0;
            }
            return amount;
        }

        consumeZtxt(slice) {
            const state = this.zTxtState;
            if (!state || state.skip) return;
            if (!state.decided) {
                state.preview.set(slice, state.previewLength);
                state.previewLength += slice.length;
                const preview = state.preview.subarray(0, state.previewLength);
                const separator = findZero(preview, 0);
                if (separator > 79 || separator === 0) {
                    addTextDiagnostic(this.collector, CHUNK_ZTXT, this.currentChunkOffset, 'invalid zTXt keyword grammar');
                    state.decided = true;
                    state.skip = true;
                    return;
                }
                if (separator < 0) {
                    if (state.previewLength >= state.preview.length) {
                        addTextDiagnostic(this.collector, CHUNK_ZTXT, this.currentChunkOffset, 'invalid zTXt keyword grammar');
                        state.decided = true;
                        state.skip = true;
                    }
                    return;
                }
                if (state.previewLength < separator + 2) return;
                const keywordBytes = preview.slice(0, separator);
                if (!isValidZtxtKeywordBytes(keywordBytes)) {
                    addTextDiagnostic(this.collector, CHUNK_ZTXT, this.currentChunkOffset, 'invalid Latin-1 keyword');
                    state.decided = true;
                    state.skip = true;
                    return;
                }
                const keyword = decodeLatin1(keywordBytes);
                state.keyword = keyword;
                if (!ZTXT_ALLOWED_KEYWORDS.has(keyword)) {
                    state.decided = true;
                    state.skip = true;
                    return;
                }
                const compressionMethod = preview[separator + 1];
                if (compressionMethod !== 0) {
                    addTextDiagnostic(this.collector, CHUNK_ZTXT, this.currentChunkOffset, 'unsupported zTXt compression method', keyword, null, compressionMethod);
                    state.decided = true;
                    state.skip = true;
                    return;
                }
                const compressedLength = this.currentLength - (separator + 2);
                if (compressedLength > MAX_ZTXT_COMPRESSED_BYTES) {
                    addZtxtResourceDiagnostic(this.collector, this.currentChunkOffset, 'MAX_ZTXT_COMPRESSED_BYTES', compressedLength, keyword);
                    state.decided = true;
                    state.skip = true;
                    return;
                }
                state.decided = true;
                state.allowed = true;
                this.currentData = new Uint8Array(this.currentLength);
                this.currentData.set(preview.subarray(0, state.previewLength), 0);
                return;
            }
            if (state.allowed && this.currentData) {
                this.currentData.set(slice, this.currentDataOffset);
            }
        }

        completeChunk(crcBytes) {
            if (this.currentType === CHUNK_ZTXT && this.zTxtState && !this.zTxtState.decided) {
                addTextDiagnostic(this.collector, CHUNK_ZTXT, this.currentChunkOffset, 'invalid zTXt keyword grammar');
                this.zTxtState.decided = true;
                this.zTxtState.skip = true;
            }
            const expectedCrc = readUint32(crcBytes, 0);
            const actualCrc = globalObject.finalizeCrc32(this.currentCrcState) >>> 0;
            if (actualCrc !== expectedCrc) {
                if (this.currentType === CHUNK_TEXT || this.currentType === CHUNK_ITXT || this.currentType === CHUNK_ZTXT) {
                    const keyword = this.currentData ? getSafeTextKeyword(this.currentData) : null;
                    addTextDiagnostic(
                        this.collector,
                        this.currentType,
                        this.currentChunkOffset,
                        'text chunk CRC mismatch',
                        keyword,
                    );
                } else if (isCriticalType(this.currentTypeBytes)) {
                    throw new PngStructuralError(`Critical PNG chunk CRC mismatch: ${this.currentType}`);
                } else {
                    this.collector.add({ category: 'ancillary-crc-ignored', chunkType: this.currentType, offset: this.currentChunkOffset, detail: 'CRC mismatch' });
                }
            } else {
                this.acceptChunk();
            }
            this.currentType = null;
            this.currentTypeBytes = null;
            this.currentData = null;
            this.currentDataOffset = 0;
            this.currentCrcState = null;
            this.zTxtState = null;
            if (this.state !== 'DONE') this.state = 'CHUNK_LENGTH';
        }

        acceptChunk() {
            if (this.currentType === CHUNK_IHDR) this.acceptIhdr();
            else if (this.currentType === CHUNK_TEXT || this.currentType === CHUNK_ITXT) {
                if (this.currentData) {
                    const parsed = Object.create(null);
                    parseTextChunk(this.currentType, this.currentData, this.currentChunkOffset, this.collector, parsed);
                    this.captureDebugMetadata(this.currentType, parsed, 'body');
                    Object.assign(this.metadata, parsed);
                    if (this.hasStealthSuppressingMetadata()) this.suppressStealthForNormalMetadata();
                }
            } else if (this.currentType === CHUNK_ZTXT) {
                if (this.currentData && this.zTxtState?.allowed) {
                    if (this.debugEnabled) {
                        const parsed = Object.create(null);
                        parseZtxt(this.currentData, this.currentChunkOffset, this.collector, parsed);
                        this.captureDebugMetadata(this.currentType, parsed, 'body');
                        for (const [key, value] of Object.entries(parsed)) {
                            if (this.metadata[key] === undefined) this.metadata[key] = value;
                        }
                    } else {
                        parseZtxt(this.currentData, this.currentChunkOffset, this.collector, this.metadata);
                    }
                    if (this.hasStealthSuppressingMetadata()) this.suppressStealthForNormalMetadata();
                }
            } else if (this.currentType === CHUNK_EXIF) {
                const parsed = globalObject.extractExifPayload(this.currentData || new Uint8Array(0), {
                    declaredLength: this.currentLength,
                });
                if (parsed && Object.keys(parsed).length > 0) {
                    this.captureDebugMetadata('eXIf', parsed, 'body');
                    Object.assign(this.metadata, parsed);
                    if (parsed.metadataPartial === true) {
                        this.metadataPartial = true;
                        this.collector.add({
                            category: 'exif-incomplete',
                            offset: this.currentChunkOffset,
                            parserState: 'partial',
                        });
                    }
                    if (this.hasStealthSuppressingMetadata()) this.suppressStealthForNormalMetadata();
                } else if (parsed?.parserState === 'unresolved' || parsed?.parserState === 'resource-limit') {
                    this.metadataChunkIncomplete = true;
                    this.collector.add({
                        category: 'exif-incomplete',
                        offset: this.currentChunkOffset,
                        parserState: parsed.parserState,
                    });
                }
            } else if (this.currentType === CHUNK_IEND) {
                this.iendSeen = true;
                this.analysisEndReason = END_VALID_IEND;
                this.state = 'DONE';
            }
        }

        addDebugCarrier(carrier, data) {
            if (!this.debugEnabled) return;
            this.debugCarriers.push(Object.assign({ carrier }, data));
        }

        captureDebugMetadata(carrier, parsed, location) {
            if (!this.debugEnabled || !parsed) return;
            for (const [key, value] of Object.entries(parsed)) {
                this.addDebugCarrier(carrier, { key, value, location });
            }
        }

        hasStealthSuppressingMetadata() {
            if (this.debugEnabled || this.forceStealth) return false;
            const keys = Object.keys(this.metadata);
            if (keys.length === 0) return false;
            // U-5 / REQ-G6: 抑制は生成系キーに限る。Software・来歴・日時の
            // 存在では抑制しない（分類は metadata_classifier.js が正）。
            const classifier = globalObject.MetadataClassifier;
            if (classifier && typeof classifier.hasStealthGenerationCarrier === 'function') {
                return classifier.hasStealthGenerationCarrier(this.metadata);
            }
            return keys.some(key => key !== 'Software');
        }

        suppressStealthForNormalMetadata() {
            if (this.stealthSuppressedByNormalMetadata) return;
            this.stealthSuppressedByNormalMetadata = true;
            this.stealthStopped = true;
            this.stealthResult = null;
            this.idatFramingOnly = true;
            const diagnosticOffset = this.idatChunkOffset === null ? this.offset : this.idatChunkOffset;
            releaseCandidates(this.candidates, diagnosticOffset);
            for (const candidate of this.candidates) {
                candidate.result = null;
                candidate.releaseDiagnosticPending = false;
                candidate.releaseDiagnosticEmitted = true;
            }
            if (this.rowAssembler) {
                this.rowAssembler.candidates = [];
                this.rowAssembler.stopped = true;
            }
            this.idatInflate = null;
            this.idatStructureValidator = null;
            this.rowAssembler = null;
        }

        acceptIhdr() {
            const data = this.currentData;
            const width = readUint32(data, 0);
            const height = readUint32(data, 4);
            const bitDepth = data[8];
            const colorType = data[9];
            const compression = data[10];
            const filter = data[11];
            const interlace = data[12];
            if (compression !== 0 || filter !== 0) throw new PngStructuralError('PNG IHDR compression or filter method is invalid.');
            if (!isValidIhdrCombination(bitDepth, colorType, interlace)) {
                throw new PngStructuralError('PNG IHDR bit depth, color type, or interlace method is invalid.');
            }
            this.ihdr = { width, height, bitDepth, colorType, interlace };
            this.layout = makeLayout(width, height, bitDepth, colorType, interlace, this.collector, this.currentChunkOffset);
            const pixelCount = width * height;
            if (pixelCount > MAX_STEALTH_PIXELS && !this.debugEnabled) {
                addUnsupportedDiagnostic(this.collector, 'unsupported-stealth-pixel-limit', {
                    width,
                    height,
                    pixelCount,
                    limit: MAX_STEALTH_PIXELS,
                });
                this.candidates = [];
                this.structureLayout = null;
                this.idatFramingOnly = true;
                return;
            }
            if (!this.layout) {
                this.candidates = [];
                this.structureLayout = null;
                this.idatFramingOnly = true;
                return;
            }
            this.structureLayout = makeStructureLayout(
                width,
                height,
                bitDepth,
                colorType,
                interlace,
                this.currentChunkOffset,
            );
            this.candidates = [];
            const totalRgbBits = width * height * 3;
            const totalAlphaBits = width * height;
            for (const mode of this.layout.candidates) {
                this.candidates.push(makeCandidate(
                    mode, width, height,
                    mode === 'RGB' ? totalRgbBits : totalAlphaBits,
                    this.salvageEnabled,
                ));
            }
            this.idatFramingOnly = false;
        }

        checkStealthStop() {
            if (this.stealthStopped || !this.layout || !this.rowAssembler) return;
            const completed = this.candidates.find((candidate) => candidate.state === 'COMPLETE' && candidate.result);
            const diagnosticOffset = this.idatChunkOffset === null ? this.offset : this.idatChunkOffset;
            if (completed) {
                this.stealthResult = completed.result;
                this.stealthInfo = {
                    key: completed.result.key,
                    value: completed.result.value,
                    mode: completed.mode,
                    signature: completed.signature,
                    compressed: completed.compressed === true,
                    state: 'full',
                    recoveredBytes: completed.result.recoveredBytes,
                };
                this.stealthStopped = true;
                this.addDebugCarrier('stealth', {
                    mode: completed.mode,
                    signature: completed.signature,
                    compressed: completed.compressed === true,
                    value: completed.result.value,
                    state: 'full',
                    location: 'IDAT',
                    outcome: 'matched',
                });
                releaseCandidates(this.candidates, diagnosticOffset, completed);
                if (this.rowAssembler) this.rowAssembler.candidates = [];
                return;
            }
            // 署名が一致した候補が復号できず、他に完全復号した候補が無い場合だけ、
            // 部分復号を一度だけ試す（明示操作の走査に限る）。
            const salvagePending = this.candidates.filter((candidate) => candidate.state === 'SALVAGE_PENDING');
            const allResolved = this.candidates.every((candidate) =>
                candidate.state === 'REJECTED' || candidate.state === 'SALVAGE_PENDING');
            if (salvagePending.length > 0 && allResolved) {
                let chosen = null;
                for (const candidate of salvagePending) {
                    const salvaged = salvageStealthCandidate(candidate, diagnosticOffset);
                    this.addDebugCarrier('stealth', {
                        mode: candidate.mode,
                        signature: candidate.signature,
                        compressed: candidate.compressed === true,
                        state: salvaged.state,
                        recoveredBytes: salvaged.bytes,
                        fieldCount: salvaged.fields.length,
                        location: 'IDAT',
                        outcome: salvaged.state,
                    });
                    if (!chosen || (chosen.salvaged.state !== 'partial' && salvaged.state === 'partial')) {
                        chosen = { candidate, salvaged };
                    }
                }
                if (chosen) {
                    const { candidate, salvaged } = chosen;
                    this.stealthResult = {
                        key: stealthResultKey(candidate.mode, salvaged.state),
                        value: salvaged.text,
                        state: salvaged.state,
                        recoveredBytes: salvaged.bytes,
                    };
                    this.stealthInfo = {
                        key: this.stealthResult.key,
                        value: salvaged.text,
                        mode: candidate.mode,
                        signature: candidate.signature,
                        compressed: candidate.compressed === true,
                        state: salvaged.state,
                        recoveredBytes: salvaged.bytes,
                        ...(salvaged.state === 'partial' ? { fields: salvaged.fields.slice() } : {}),
                    };
                    this.collector.add({
                        category: 'stealth-candidate-salvaged',
                        candidate: candidate.mode,
                        signature: candidate.signature,
                        offset: diagnosticOffset,
                        state: salvaged.state,
                        recoveredBytes: salvaged.bytes,
                    });
                }
                this.stealthStopped = true;
                releaseCandidates(this.candidates, diagnosticOffset);
                if (this.rowAssembler) {
                    // 行の検証は最後まで続ける（打ち切ると finishIdat が
                    // 「IHDR と一致しない」と判断し、正常な PNG まで失敗する）。
                    this.rowAssembler.candidates = [];
                }
                return;
            }
            if (allCandidatesRejected(this.candidates)) {
                this.stealthStopped = true;
                this.idatFramingOnly = true;
                this.analysisEndReason = END_INTENTIONAL_STOP;
                this.collector.add({
                    category: 'intentional-stealth-stop',
                    offset: diagnosticOffset,
                    decodedRows: this.rowAssembler ? this.rowAssembler.rowsCompleted : 0,
                });
                for (const candidate of this.candidates) {
                    this.addDebugCarrier('stealth', {
                        mode: candidate.mode,
                        signature: candidate.signature,
                        outcome: 'rejected',
                        reason: candidate.rejectionDetail || 'signature-mismatch',
                        location: 'IDAT',
                    });
                }
                releaseCandidates(this.candidates, diagnosticOffset);
                if (this.rowAssembler) {
                    this.rowAssembler.candidates = [];
                    this.rowAssembler.stopped = true;
                }
            }
        }

        finishIdat() {
            this.idatEnded = true;
            this.idatOpen = false;
            if (this.idatFramingOnly || !this.idatInflate) {
                this.idatInflate = null;
                this.rowAssembler = null;
                this.idatStructureValidator = null;
                return;
            }
            if (!this.idatInflate.ended) {
                const finished = this.idatInflate.push(new Uint8Array(0), true);
                if (!finished && this.idatInflate.err === 0) {
                    throw new PngStructuralError('PNG IDAT zlib stream did not finish.', this.idatChunkOffset);
                }
            }
            if (this.idatInflate.err !== 0 || !this.idatInflate.ended) {
                throw new PngStructuralError('PNG IDAT zlib stream is incomplete.', this.idatChunkOffset);
            }
            if (this.rowAssembler && (this.rowAssembler.scanlineOffset !== 0 || this.rowAssembler.rowsCompleted !== this.layout.height ||
                this.rowAssembler.decodedBytes !== this.layout.height * (this.layout.rowBytes + 1))) {
                throw new PngStructuralError(
                    'PNG IDAT decoded size does not match IHDR.',
                    this.idatChunkOffset,
                );
            }
            if (this.idatStructureValidator) this.idatStructureValidator.assertComplete();
            this.checkStealthStop();
            this.idatInflate = null;
            this.rowAssembler = null;
            this.idatStructureValidator = null;
        }

        finishInput() {
            if (this.state !== 'DONE') {
                this.analysisEndReason = END_TRUNCATED;
                this.state = 'INVALID';
                return this.makeResult();
            }
            return this.makeResult();
        }

        mergeTrailingMetadata(source) {
            if (!source || typeof source !== 'object') return;
            let merged = false;
            for (const key of Object.keys(source)) {
                const adopted = this.metadata[key] === undefined;
                this.addDebugCarrier('trailing', {
                    key,
                    value: source[key],
                    location: 'after-IEND',
                    outcome: adopted ? 'adopted' : 'suppressed-existing',
                });
                if (adopted) {
                    this.metadata[key] = source[key];
                    merged = true;
                }
            }
            if (merged && source.metadataPartial === true) this.metadataPartial = true;
        }

        noteLimit(reason) {
            if (!reason) return;
            this.limitReason = this.limitReason || reason;
        }

        scanTrailingBytes(bytes, absoluteStart) {
            if (!bytes || bytes.length < 12) return;
            const end = Math.min(bytes.length, this.maxTrailingBytes);
            if (bytes.length > end) this.noteLimit('png-trailing-limit');
            let cursor = 0;
            while (cursor + 12 <= end) {
                const length = readUint32(bytes, cursor);
                const typeBytes = bytes.subarray(cursor + 4, cursor + 8);
                if (!typeBytes.every(isChunkTypeByte)) return;
                const type = ascii(typeBytes);
                const dataStart = cursor + 8;
                const dataEnd = dataStart + length;
                const chunkEnd = dataEnd + 4;
                if (!Number.isSafeInteger(chunkEnd) || chunkEnd > end) return;
                const data = bytes.subarray(dataStart, dataEnd);
                const storedCrc = readUint32(bytes, dataEnd);
                const isTargetType = type === CHUNK_TEXT || type === CHUNK_ITXT ||
                    type === CHUNK_ZTXT || type === CHUNK_EXIF;

                if (!isTargetType) {
                    cursor = chunkEnd;
                    continue;
                }

                if (type === CHUNK_ZTXT) {
                    const separator = findZero(data, 0);
                    if (separator <= 0 || separator > 79) {
                        addTextDiagnostic(this.collector, CHUNK_ZTXT, absoluteStart + cursor, 'invalid zTXt keyword grammar');
                        cursor = chunkEnd;
                        continue;
                    }
                    const keywordBytes = data.subarray(0, separator);
                    if (!isValidZtxtKeywordBytes(keywordBytes)) {
                        addTextDiagnostic(this.collector, CHUNK_ZTXT, absoluteStart + cursor, 'invalid Latin-1 keyword');
                        cursor = chunkEnd;
                        continue;
                    }
                    const keyword = decodeLatin1(keywordBytes);
                    if (!ZTXT_ALLOWED_KEYWORDS.has(keyword)) {
                        cursor = chunkEnd;
                        continue;
                    }
                    if (separator + 2 > data.length) {
                        addTextDiagnostic(this.collector, CHUNK_ZTXT, absoluteStart + cursor, 'zTXt compression method is missing', keyword);
                        cursor = chunkEnd;
                        continue;
                    }
                    if (data[separator + 1] !== 0) {
                        addTextDiagnostic(this.collector, CHUNK_ZTXT, absoluteStart + cursor, 'unsupported zTXt compression method', keyword, null, data[separator + 1]);
                        cursor = chunkEnd;
                        continue;
                    }
                    const compressedLength = data.length - separator - 2;
                    if (compressedLength > MAX_ZTXT_COMPRESSED_BYTES) {
                        addZtxtResourceDiagnostic(this.collector, absoluteStart + cursor, 'MAX_ZTXT_COMPRESSED_BYTES', compressedLength, keyword);
                        cursor = chunkEnd;
                        continue;
                    }
                }

                let crcState = globalObject.createCrc32State();
                crcState = globalObject.updateCrc32(crcState, typeBytes);
                crcState = globalObject.updateCrc32(crcState, data);
                const actualCrc = globalObject.finalizeCrc32(crcState) >>> 0;
                if (actualCrc !== storedCrc) {
                    cursor = chunkEnd;
                    continue;
                }

                if (type === CHUNK_TEXT) {
                    const parsed = {};
                    parseTtext(data, absoluteStart + cursor, this.collector, parsed);
                    this.mergeTrailingMetadata(parsed);
                } else if (type === CHUNK_ITXT) {
                    const parsed = {};
                    parseItxt(data, absoluteStart + cursor, this.collector, parsed);
                    this.mergeTrailingMetadata(parsed);
                } else if (type === CHUNK_ZTXT) {
                    const parsed = {};
                    parseZtxt(data, absoluteStart + cursor, this.collector, parsed);
                    this.mergeTrailingMetadata(parsed);
                } else if (type === CHUNK_EXIF) {
                    if (data.length > this.maxExifChunkBytes) this.noteLimit('png-exif-prefix-limit');
                    const parsed = globalObject.extractExifPayload(
                        data.subarray(0, Math.min(data.length, this.maxExifChunkBytes)),
                        { declaredLength: data.length },
                    );
                    this.mergeTrailingMetadata(parsed);
                }
                cursor = chunkEnd;
            }
        }

        makeResult() {
            const result = this.makeResultInternal();
            // オンデマンド判定では、通常メタデータがあっても検出結果を
            // metadata とは別枠で返す（metadata の上書きはしない）。
            // 明示走査の結果は、デバッグ表示が有効でも必ず返す。呼び出し側は
            // result.stealth だけを転送するため、ここで落とすと結果が消える。
            if (this.forceStealth && this.stealthInfo) {
                result.stealth = this.stealthInfo;
            }
            if (!this.debugEnabled) return result;
            // 打ち切りの理由は、広げた先に残っている上限ごとに区別できる文字列で残す。
            const diagnosticLimit = (result.diagnostics || [])
                .map(entry => limitReasonForName(entry && entry.limit))
                .find(Boolean);
            const limited = this.limitReason ||
                (result.status === STATUS_RESOURCE_LIMIT ? limitReasonForName(result.limit) : null) ||
                diagnosticLimit ||
                (this.idatSeen
                    ? (this.idatFramingOnly ? 'png-idat-framing-only' : null)
                    : 'png-idat-not-acquired');
            result.debug = {
                enabled: true,
                carriers: this.debugCarriers.slice(),
                limited,
            };
            return result;
        }

        makeResultInternal() {
            const diagnosticOffset = this.idatChunkOffset === null ? this.offset : this.idatChunkOffset;
            if (this.iendSeen && this.analysisEndReason === END_VALID_IEND) {
                flushCandidateReleaseDiagnostics(
                    this.candidates,
                    this.collector,
                    this.stealthResult,
                );
            }
            const diagnostics = this.collector.snapshot();
            if (this.analysisEndReason === END_TRUNCATED) {
                return { status: STATUS_INVALID, reason: 'truncated', diagnostics };
            }
            if (this.analysisEndReason === END_STRUCTURAL) {
                return { status: STATUS_INVALID, reason: 'structural', diagnostics };
            }
            if (this.analysisEndReason === END_RESOURCE) {
                return { status: STATUS_RESOURCE_LIMIT, limit: this.resourceLimit, observed: this.resourceObserved, diagnostics };
            }
            if (!this.iendSeen) return { status: STATUS_INVALID, reason: 'truncated', diagnostics };
            const metadataKeys = Object.keys(this.metadata);
            // U-5 / REQ-G6 と同じ述語で優先を決める。来歴・日時だけの画像では
            // 通常メタデータを優先せず、画素から回収した Stealth を返す。
            const hasGenerationCarrier = metadataKeys.length > 0 && (
                globalObject.MetadataClassifier
                    ? globalObject.MetadataClassifier.hasStealthGenerationCarrier(this.metadata)
                    : metadataKeys.some(key => key !== 'Software')
            );
            if (hasGenerationCarrier) {
                let metadata = this.metadata;
                if (this.debugEnabled && this.stealthResult) {
                    metadata = Object.assign(Object.create(null), this.metadata);
                    if (metadata[this.stealthResult.key] === undefined) {
                        metadata[this.stealthResult.key] = this.stealthResult.value;
                    }
                }
                return {
                    status: STATUS_NORMAL,
                    metadata,
                    ...(this.metadataPartial || this.metadataChunkIncomplete ? { metadataPartial: true } : {}),
                    diagnostics,
                };
            }
            if (this.stealthResult) {
                const metadata = Object.create(null);
                metadata[this.stealthResult.key] = this.stealthResult.value;
                return {
                    status: STATUS_STEALTH,
                    metadata,
                    ...(this.metadataChunkIncomplete ? { metadataPartial: true } : {}),
                    diagnostics,
                };
            }
            if (metadataKeys.length > 0) {
                return {
                    status: STATUS_NORMAL,
                    metadata: this.metadata,
                    ...(this.metadataPartial || this.metadataChunkIncomplete ? { metadataPartial: true } : {}),
                    diagnostics,
                };
            }
            if (this.metadataChunkIncomplete) {
                return { status: 'unresolved', reason: 'metadata-incomplete', diagnostics };
            }
            return { status: STATUS_NOT_FOUND, diagnostics };
        }
    }

    function appendResourceDiagnostic(scanner, error) {
        const priorDiagnostics = scanner.collector.snapshot();
        scanner.collector.add({
            category: 'whole-scan-resource-limit',
            limit: error.limit,
            observed: error.observed,
            offset: error.offset === undefined ? scanner.currentChunkOffset : error.offset,
            priorDiagnostics,
        });
        scanner.analysisEndReason = END_RESOURCE;
        scanner.resourceLimit = error.limit;
        scanner.resourceObserved = error.observed;
        scanner.state = 'INVALID';
    }

    function appendStructuralDiagnostic(scanner, error) {
        scanner.collector.add({
            category: 'structural-invalidity',
            offset: error.offset === undefined ? scanner.currentChunkOffset : error.offset,
            detail: error.message,
        });
        scanner.analysisEndReason = END_STRUCTURAL;
        scanner.state = 'INVALID';
    }

    function scanWithScanner(scanner, input) {
        try {
            scanner.feed(input);
            return scanner.finishInput();
        } catch (error) {
            if (error instanceof PngResourceLimitError) {
                appendResourceDiagnostic(scanner, error);
                return scanner.makeResult();
            }
            if (error instanceof PngStructuralError) {
                appendStructuralDiagnostic(scanner, error);
                return scanner.makeResult();
            }
            throw error;
        }
    }

    function scanPngMetadataBuffer(buffer, options) {
        requireDependencies();
        const scanner = new PngChunkScanner(options);
        return scanWithScanner(scanner, toUint8Array(buffer));
    }

    /**
     * abort由来の失敗を呼び出し側が識別できるようにする。
     * abort結果をsuccessやnot-foundへ変換させないため、名前を固定する。
     * @param {string} message - エラーメッセージ
     * @returns {Error}
     */
    function createAbortError(message) {
        const error = new Error(message);
        error.name = 'AbortError';
        return error;
    }

    async function cancelReader(reader, reason = undefined) {
        try {
            await reader.cancel(reason);
        } catch (error) {
            // 解析失敗時のreader解放を優先し、cancel失敗は結果を上書きしない。
        }
    }

    async function scanPngMetadataStream(readableStream, options) {
        requireDependencies();
        if (!readableStream || typeof readableStream.getReader !== 'function') {
            throw new TypeError('PNG scanner stream input must be a ReadableStream.');
        }
        const scanner = new PngChunkScanner(options);
        const reader = readableStream.getReader();
        // 異常終了（abort、read rejection、予期しない例外）では下流bodyを止めるため
        // cancelしてからreleaseする。cancel失敗は元の失敗理由を上書きしない。
        let readerCancelled = false;
        let readerCancellationPromise = null;
        let terminatedNormally = false;
        let abortListener = null;
        const cancelActiveReader = (reason) => {
            if (readerCancellationPromise) return readerCancellationPromise;
            readerCancelled = true;
            readerCancellationPromise = cancelReader(reader, reason);
            return readerCancellationPromise;
        };
        try {
            if (options?.signal) {
                abortListener = () => {
                    void cancelActiveReader(createAbortError('PNG scan aborted.'));
                };
                options.signal.addEventListener('abort', abortListener, { once: true });
                if (options.signal.aborted) abortListener();
            }
            while (true) {
                scanner.checkAbort();
                const record = await reader.read();
                scanner.checkAbort();
                if (record.done) break;
                if (record.value === undefined || record.value === null) {
                    throw new TypeError('PNG scanner stream returned an empty chunk value.');
                }
                try {
                    scanner.feed(record.value);
                } catch (error) {
                    if (error instanceof PngResourceLimitError) {
                        appendResourceDiagnostic(scanner, error);
                        await cancelActiveReader();
                        scanner.checkAbort();
                        readerCancelled = true;
                        terminatedNormally = true;
                        return scanner.makeResult();
                    }
                    if (error instanceof PngStructuralError) {
                        appendStructuralDiagnostic(scanner, error);
                        await cancelActiveReader();
                        scanner.checkAbort();
                        readerCancelled = true;
                        terminatedNormally = true;
                        return scanner.makeResult();
                    }
                    throw error;
                }
                if (scanner.state === 'DONE') {
                    // IEND後のsuffix転送を継続させない。reader.cancel()失敗は
                    // scanner結果を隠さないようcancelReader内で握りつぶす。
                    await cancelActiveReader();
                    scanner.checkAbort();
                    readerCancelled = true;
                    terminatedNormally = true;
                    return scanner.makeResult();
                }
            }
            scanner.checkAbort();
            const result = scanner.finishInput();
            terminatedNormally = true;
            return result;
        } finally {
            if (options?.signal && abortListener) {
                options.signal.removeEventListener('abort', abortListener);
            }
            if (!terminatedNormally && !readerCancelled) {
                await cancelActiveReader();
            } else if (readerCancellationPromise) {
                await readerCancellationPromise;
            }
            reader.releaseLock();
        }
    }

    globalObject.scanPngMetadataBuffer = scanPngMetadataBuffer;
    globalObject.scanPngMetadataStream = scanPngMetadataStream;
    // 追補5 A': 署名だけを見る軽量プローブ（background から使う）。
    globalObject.probeStealthSignature = probeStealthSignature;
    globalObject.PNG_METADATA_SCANNER_CONSTANTS = Object.freeze({
        MAX_PNG_DIMENSION,
        MAX_ROW_BYTES,
        MAX_DECODED_BYTES,
        MAX_STEALTH_COMPRESSED_BYTES,
        MAX_STEALTH_METADATA_BYTES,
        MAX_TEXT_CHUNK_BYTES,
        MAX_STEALTH_HEADER_ROWS,
        MAX_STEALTH_PIXELS,
        MAX_ZTXT_COMPRESSED_BYTES,
        MAX_TRAILING_BYTES,
        ANALYSIS_END_REASONS: Object.freeze([
            END_VALID_IEND,
            END_TRUNCATED,
            END_STRUCTURAL,
            END_RESOURCE,
            END_INTENTIONAL_STOP,
        ]),
        STEALTH_SIGNATURES,
        probeStealthSignature,
    });
})(typeof globalThis !== 'undefined' ? globalThis : self);
