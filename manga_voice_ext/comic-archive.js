/* Offline local comic archive loader for Manga Voice Reader (CBZ/ZIP + CBR/RAR). */
(function initMveComicArchive(global) {
  "use strict";

  const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
  const IGNORED_PATH_RE = /(?:^|\/)(?:__MACOSX\/|\.)/i;

  const MIME_BY_EXT = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    avif: "image/avif",
    bmp: "image/bmp"
  };

  function getMimeFromFilename(name) {
    const m = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
    return (m && MIME_BY_EXT[m[1]]) || "image/jpeg";
  }

  function isComicImagePath(name) {
    if (!name || typeof name !== "string") return false;
    const normalized = name.replace(/\\/g, "/");
    if (normalized.endsWith("/")) return false;
    if (IGNORED_PATH_RE.test(normalized)) return false;
    return IMAGE_EXT_RE.test(normalized);
  }

  const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  function comparePathsNatural(a, b) {
    return naturalCollator.compare(
      String(a || "").replace(/\\/g, "/"),
      String(b || "").replace(/\\/g, "/")
    );
  }

  async function detectArchiveType(file) {
    if (!file) return "unknown";
    const headBuf = await file.slice(0, 8).arrayBuffer();
    const b = new Uint8Array(headBuf);

    // %PDF-
    if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) {
      return "pdf";
    }
    // ZIP (PK\x03\x04, PK\x05\x06, PK\x07\x08) — covers .cbz and misnamed ZIP .cbr
    if (
      b.length >= 4 &&
      b[0] === 0x50 &&
      b[1] === 0x4b &&
      ((b[2] === 0x03 && b[3] === 0x04) ||
        (b[2] === 0x05 && b[3] === 0x06) ||
        (b[2] === 0x07 && b[3] === 0x08))
    ) {
      return "zip";
    }
    // RAR4 / RAR5 (Rar!\x1a\x07)
    if (
      b.length >= 6 &&
      b[0] === 0x52 &&
      b[1] === 0x61 &&
      b[2] === 0x72 &&
      b[3] === 0x21 &&
      b[4] === 0x1a &&
      b[5] === 0x07
    ) {
      return "rar";
    }

    const lower = String(file.name || "").toLowerCase();
    if (lower.endsWith(".pdf")) return "pdf";
    if (lower.endsWith(".cbz") || lower.endsWith(".zip")) return "zip";
    if (lower.endsWith(".cbr") || lower.endsWith(".rar")) return "rar";
    return "unknown";
  }

  function decodeZipFilename(bytes, isUtf8) {
    try {
      return new TextDecoder(isUtf8 ? "utf-8" : "latin1").decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }

  async function inflateRawBytes(compressedBytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser does not support DecompressionStream for CBZ extraction.");
    }
    const ds = new DecompressionStream("deflate-raw");
    const stream = new Blob([compressedBytes]).stream().pipeThrough(ds);
    const outBuf = await new Response(stream).arrayBuffer();
    return new Uint8Array(outBuf);
  }

  async function openZipArchive(file) {
    const fileSize = file.size;
    if (fileSize < 22) {
      throw new Error("Invalid CBZ/ZIP archive (file too small).");
    }

    // Read up to last 65557 bytes to locate End of Central Directory (EOCD).
    const tailSize = Math.min(fileSize, 65557);
    const tailOffset = fileSize - tailSize;
    const tailBuf = await file.slice(tailOffset, fileSize).arrayBuffer();
    const tailView = new DataView(tailBuf);

    let eocdPos = -1;
    for (let i = tailSize - 22; i >= 0; i -= 1) {
      if (tailView.getUint32(i, true) === 0x06054b50) {
        const commentLen = tailView.getUint16(i + 20, true);
        if (i + 22 + commentLen <= tailSize) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos === -1) {
      throw new Error("Could not find ZIP central directory in this CBZ file.");
    }

    let cdSize = tailView.getUint32(eocdPos + 12, true);
    let cdOffset = tailView.getUint32(eocdPos + 16, true);
    let totalEntries = tailView.getUint16(eocdPos + 10, true);

    // Handle ZIP64 EOCD locator when sizes/offsets overflow 32 bits.
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
      if (eocdPos >= 20 && tailView.getUint32(eocdPos - 20, true) === 0x07064b50) {
        const z64Offset = Number(tailView.getBigUint64(eocdPos - 12, true));
        const z64Buf = await file.slice(z64Offset, z64Offset + 56).arrayBuffer();
        const z64View = new DataView(z64Buf);
        if (z64View.getUint32(0, true) === 0x06064b50) {
          totalEntries = Number(z64View.getBigUint64(32, true));
          cdSize = Number(z64View.getBigUint64(40, true));
          cdOffset = Number(z64View.getBigUint64(48, true));
        }
      }
    }

    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize) {
      throw new Error("Invalid ZIP central directory bounds.");
    }

    const cdBuf = await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
    const cdView = new DataView(cdBuf);
    const cdBytes = new Uint8Array(cdBuf);
    const entries = [];

    let pos = 0;
    while (pos + 46 <= cdBytes.length && entries.length < totalEntries) {
      const sig = cdView.getUint32(pos, true);
      if (sig !== 0x02014b50) break;

      const flags = cdView.getUint16(pos + 8, true);
      const method = cdView.getUint16(pos + 10, true);
      let compressedSize = cdView.getUint32(pos + 20, true);
      let uncompressedSize = cdView.getUint32(pos + 24, true);
      const nameLen = cdView.getUint16(pos + 28, true);
      const extraLen = cdView.getUint16(pos + 30, true);
      const commentLen = cdView.getUint16(pos + 32, true);
      let localHeaderOffset = cdView.getUint32(pos + 42, true);

      const nameBytes = cdBytes.subarray(pos + 46, pos + 46 + nameLen);
      const name = decodeZipFilename(nameBytes, (flags & 0x0800) !== 0);

      // Parse ZIP64 extra field if needed.
      if (
        extraLen > 0 &&
        (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff)
      ) {
        let ep = pos + 46 + nameLen;
        const extraEnd = ep + extraLen;
        while (ep + 4 <= extraEnd && extraEnd <= cdBytes.length) {
          const headerId = cdView.getUint16(ep, true);
          const dataSize = cdView.getUint16(ep + 2, true);
          ep += 4;
          if (headerId === 0x0001) {
            let p64 = ep;
            if (uncompressedSize === 0xffffffff && p64 + 8 <= ep + dataSize) {
              uncompressedSize = Number(cdView.getBigUint64(p64, true));
              p64 += 8;
            }
            if (compressedSize === 0xffffffff && p64 + 8 <= ep + dataSize) {
              compressedSize = Number(cdView.getBigUint64(p64, true));
              p64 += 8;
            }
            if (localHeaderOffset === 0xffffffff && p64 + 8 <= ep + dataSize) {
              localHeaderOffset = Number(cdView.getBigUint64(p64, true));
            }
            break;
          }
          ep += dataSize;
        }
      }

      if (isComicImagePath(name)) {
        if ((flags & 0x0001) !== 0) {
          throw new Error("Password-protected CBZ archives are not supported.");
        }
        entries.push({
          name,
          method,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
          mimeType: getMimeFromFilename(name)
        });
      }

      pos += 46 + nameLen + extraLen + commentLen;
    }

    entries.sort((a, b) => comparePathsNatural(a.name, b.name));
    if (entries.length === 0) {
      throw new Error("No image pages found inside this CBZ archive.");
    }

    return {
      format: "cbz",
      pageCount: entries.length,
      pages: entries.map((e) => ({ name: e.name, mimeType: e.mimeType })),
      async getPageBlob(index) {
        const entry = entries[index];
        if (!entry) throw new Error(`CBZ page index out of range: ${index}`);

        // Read local file header (30 bytes) to locate exact start of compressed payload.
        const lhBuf = await file.slice(entry.localHeaderOffset, entry.localHeaderOffset + 30).arrayBuffer();
        const lhView = new DataView(lhBuf);
        if (lhView.getUint32(0, true) !== 0x04034b50) {
          throw new Error(`Corrupt local header for ${entry.name}`);
        }
        const lhNameLen = lhView.getUint16(26, true);
        const lhExtraLen = lhView.getUint16(28, true);
        const dataStart = entry.localHeaderOffset + 30 + lhNameLen + lhExtraLen;
        const dataBuf = await file.slice(dataStart, dataStart + entry.compressedSize).arrayBuffer();

        if (entry.method === 0) {
          return new Blob([dataBuf], { type: entry.mimeType });
        }
        if (entry.method === 8) {
          const raw = await inflateRawBytes(dataBuf);
          return new Blob([raw], { type: entry.mimeType });
        }
        throw new Error(`Unsupported ZIP compression method (${entry.method}) for ${entry.name}.`);
      },
      destroy() {
        // Nothing pinned in RAM for streaming ZIP/CBZ archives.
      }
    };
  }

  let unrarModulePromise = null;
  let unrarWasmPromise = null;

  async function loadUnrarRuntime() {
    if (!unrarModulePromise) {
      const modUrl = chrome.runtime.getURL("lib/unrar/index.mjs");
      unrarModulePromise = import(modUrl);
    }
    if (!unrarWasmPromise) {
      const wasmUrl = chrome.runtime.getURL("lib/unrar/js/unrar.wasm");
      unrarWasmPromise = fetch(wasmUrl).then((res) => {
        if (!res.ok) throw new Error(`Failed loading lib/unrar/js/unrar.wasm (HTTP ${res.status}).`);
        return res.arrayBuffer();
      });
    }
    const [mod, wasmBinary] = await Promise.all([unrarModulePromise, unrarWasmPromise]);
    if (!mod || typeof mod.createExtractorFromData !== "function") {
      throw new Error("lib/unrar/index.mjs did not export createExtractorFromData.");
    }
    return { createExtractorFromData: mod.createExtractorFromData, wasmBinary };
  }

  async function openRarArchive(file, onProgress) {
    if (typeof onProgress === "function") onProgress("Loading offline RAR decoder…");
    const { createExtractorFromData, wasmBinary } = await loadUnrarRuntime();

    if (typeof onProgress === "function") {
      const mb = (file.size / (1024 * 1024)).toFixed(0);
      onProgress(`Reading CBR archive (${mb} MB)…`);
    }
    const archiveBuf = await file.arrayBuffer();

    const listExtractor = await createExtractorFromData({
      data: archiveBuf,
      wasmBinary: wasmBinary.slice(0)
    });

    const list = listExtractor.getFileList();
    if (list && list.arcHeader && list.arcHeader.flags && list.arcHeader.flags.encrypted) {
      throw new Error("Password-protected CBR archives are not supported.");
    }

    const fileHeaders = [...(list.fileHeaders || [])];
    const imageHeaders = fileHeaders
      .filter((h) => !h.flags?.directory && isComicImagePath(h.name))
      .sort((a, b) => comparePathsNatural(a.name, b.name));

    if (imageHeaders.length === 0) {
      throw new Error("No image pages found inside this CBR archive.");
    }

    // Extract single pages on demand and keep a tiny bounded Blob cache for fast Prev/Next.
    const MAX_BLOB_CACHE = 6;
    const blobCache = new Map();
    let destroyed = false;

    async function getPageBlob(index) {
      if (destroyed) throw new Error("Archive has been closed.");
      const header = imageHeaders[index];
      if (!header) throw new Error(`CBR page index out of range: ${index}`);

      if (blobCache.has(index)) {
        const hit = blobCache.get(index);
        blobCache.delete(index);
        blobCache.set(index, hit);
        return hit;
      }

      const extractor = await createExtractorFromData({
        data: archiveBuf,
        wasmBinary: wasmBinary.slice(0)
      });
      const extracted = extractor.extract({ files: [header.name] });
      const files = [...(extracted.files || [])];
      const match = files.find((f) => f && f.extraction);
      if (!match || !match.extraction) {
        throw new Error(`Could not extract page "${header.name}" from CBR archive.`);
      }

      const mimeType = getMimeFromFilename(header.name);
      const blob = new Blob([match.extraction], { type: mimeType });
      blobCache.set(index, blob);
      while (blobCache.size > MAX_BLOB_CACHE) {
        const oldestKey = blobCache.keys().next().value;
        blobCache.delete(oldestKey);
      }
      return blob;
    }

    return {
      format: "cbr",
      pageCount: imageHeaders.length,
      pages: imageHeaders.map((h) => ({ name: h.name, mimeType: getMimeFromFilename(h.name) })),
      getPageBlob,
      destroy() {
        destroyed = true;
        blobCache.clear();
      }
    };
  }

  async function openComicArchive(file, onProgress) {
    const type = await detectArchiveType(file);
    if (type === "zip") return openZipArchive(file);
    if (type === "rar") return openRarArchive(file, onProgress);
    throw new Error(`Unsupported comic archive format (${type}). Use .pdf, .cbz, or .cbr.`);
  }

  global.MveComicArchive = {
    detectArchiveType,
    openComicArchive
  };
})(typeof self !== "undefined" ? self : window);
