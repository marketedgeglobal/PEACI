import { randomBytes } from "node:crypto";

export const INPUT_DIR = "/workspace/input";

const ZIP = (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const startsWith = (b, sig) => b.length >= sig.length && sig.every((v, i) => v === null || b[i] === v);
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

function isUtf8Text(buf) {
  if (buf.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

// Office Open XML files are zips whose entry names appear uncompressed in local headers.
function isOoxml(buf, part) {
  if (!ZIP(buf)) return false;
  const text = buf.toString("latin1");
  return text.includes("[Content_Types].xml") && text.includes(part);
}
const hasMacros = (buf) => buf.toString("latin1").includes("vbaProject.bin");

export const FILE_TYPES = {
  pdf: { mime: "application/pdf", kind: "document", check: (b) => startsWith(b, ascii("%PDF-")) },
  docx: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    kind: "document",
    check: (b) => isOoxml(b, "word/") && !hasMacros(b)
  },
  xlsx: {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    kind: "document",
    check: (b) => isOoxml(b, "xl/") && !hasMacros(b)
  },
  txt: { mime: "text/plain", kind: "text", check: isUtf8Text },
  csv: { mime: "text/csv", kind: "text", check: isUtf8Text },
  png: { mime: "image/png", kind: "image", check: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  jpg: { mime: "image/jpeg", kind: "image", check: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  jpeg: { mime: "image/jpeg", kind: "image", check: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  gif: { mime: "image/gif", kind: "image", check: (b) => startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a")) },
  webp: {
    mime: "image/webp",
    kind: "image",
    check: (b) => startsWith(b, [...ascii("RIFF"), null, null, null, null, ...ascii("WEBP")])
  }
};

export const ACCEPT = Object.keys(FILE_TYPES).map((e) => `.${e}`).join(",");

// Keeps a readable name but strips anything that could act as a path, control or shell character.
export function safeFileName(original) {
  const raw = String(original || "").normalize("NFKC").split(/[\\/]/).pop();
  const dot = raw.lastIndexOf(".");
  const ext = dot > 0 ? raw.slice(dot + 1).toLowerCase() : "";
  const base = (dot > 0 ? raw.slice(0, dot) : raw)
    .replace(/[^\p{L}\p{N} _().-]+/gu, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s_-]+|[.\s]+$/g, "")
    .slice(0, 80);
  return { name: `${base || "upload"}.${ext}`, ext };
}

/** Returns { name, ext, mime, kind } or an error code string. */
export function inspectUpload(file, { maxBytes, maxImageBytes }) {
  const { name, ext } = safeFileName(file.originalname);
  const type = Object.hasOwn(FILE_TYPES, ext) ? FILE_TYPES[ext] : null;
  if (!type) return "file_type_not_allowed";
  if (!file.buffer?.length) return "file_empty";
  if (file.buffer.length > (type.kind === "image" ? maxImageBytes : maxBytes)) return "file_too_large";
  if (!type.check(file.buffer)) return "file_content_mismatch";
  return { name, ext, mime: type.mime, kind: type.kind };
}

export function uniquePath(name, unique) {
  if (!unique) return `${INPUT_DIR}/${name}`;
  const dot = name.lastIndexOf(".");
  return `${INPUT_DIR}/${name.slice(0, dot)}-${randomBytes(3).toString("hex")}${name.slice(dot)}`;
}
