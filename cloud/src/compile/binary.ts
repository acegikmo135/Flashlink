/** Helpers for flash_binary: classify / decode a firmware image the caller already has (no compile). */
import { espHeader } from "./backend";

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ESP_MAGIC = 0xe9;
const MERGED_HEADER_AT = 0x1000;

export type Layout = "auto" | "app" | "merged";
export type EspImage =
  | { ok: true; layout: "app" | "merged"; esp: { mode: string; frequency: string; flash_size: string }; chip_id: number }
  | { ok: false; code: "BAD_IMAGE" | "TARGET_MISMATCH"; message: string };

/**
 * ESP32 images come in two shapes: an application image (starts with 0xE9, flashed at 0x10000 after the bootloader),
 * or a merged/full image (bootloader at 0x1000, i.e. 0xE9 at offset 0x1000, flashed at 0x0 as-is).
 */
export function classifyEspImage(bytes: Uint8Array, layout: Layout = "auto"): EspImage {
  const isApp = bytes.length >= 16 && bytes[0] === ESP_MAGIC;
  const isMerged = bytes.length >= MERGED_HEADER_AT + 16 && bytes[MERGED_HEADER_AT] === ESP_MAGIC && bytes[0] !== ESP_MAGIC;
  let which: "app" | "merged";
  if (layout === "app") {
    if (!isApp) return { ok: false, code: "BAD_IMAGE", message: "layout=app but the file does not start with the ESP image magic byte 0xE9." };
    which = "app";
  } else if (layout === "merged") {
    if (!isMerged) return { ok: false, code: "BAD_IMAGE", message: "layout=merged but there is no ESP bootloader image header at offset 0x1000 of the file." };
    which = "merged";
  } else if (isApp) which = "app";
  else if (isMerged) which = "merged";
  else return { ok: false, code: "BAD_IMAGE", message: "This does not look like an ESP32 firmware image (expected 0xE9 at offset 0 for an app image, or at 0x1000 for a merged image)." };
  const head = which === "app" ? bytes : bytes.subarray(MERGED_HEADER_AT);
  const esp = espHeader(head);
  if (!esp) return { ok: false, code: "BAD_IMAGE", message: "The ESP image header has an unknown flash mode/size/frequency; refusing to flash it." };
  const chip_id = head.length >= 14 ? head[12] | (head[13] << 8) : -1;
  if (chip_id !== 0) return { ok: false, code: "TARGET_MISMATCH", message: `The image was built for chip id ${chip_id}, not the classic ESP32 (0). Build it for 'ESP32 Dev Module'.` };
  return { ok: true, layout: which, esp, chip_id };
}

/** Standard or URL-safe base64, tolerating whitespace and a data: URL prefix. null when it is not valid base64. */
export function decodeBase64Image(s: string): Uint8Array | null {
  const t = s.replace(/^data:[^,]*,/, "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!t || !/^[A-Za-z0-9+/]+$/.test(t) || t.length % 4 === 1) return null;
  try {
    const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export type Fetched = { ok: true; bytes: Uint8Array } | { ok: false; code: "URL_REFUSED" | "FETCH_FAILED" | "IMAGE_TOO_LARGE"; message: string };

/** Download an image over https (public hosts only), stopping at `max` bytes. */
export async function fetchImage(rawUrl: string, max = MAX_IMAGE_BYTES, fetchFn: typeof fetch = fetch): Promise<Fetched> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, code: "URL_REFUSED", message: "Not a valid URL." };
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.username || u.password) return { ok: false, code: "URL_REFUSED", message: "Only plain https:// URLs without credentials are accepted." };
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || /^[\d.]+$/.test(host) || host.includes(":")) return { ok: false, code: "URL_REFUSED", message: "Only public host names are accepted (no IP addresses or local names)." };
  let res: Response;
  try {
    res = await fetchFn(u.toString(), { redirect: "follow", headers: { "user-agent": "mcu-bridge" }, signal: AbortSignal.timeout(25_000) });
  } catch (e) {
    return { ok: false, code: "FETCH_FAILED", message: `Could not download the file (${e instanceof Error ? e.message : "network error"}).` };
  }
  if (!res.ok || !res.body) return { ok: false, code: "FETCH_FAILED", message: `The server answered HTTP ${res.status}.` };
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) return { ok: false, code: "IMAGE_TOO_LARGE", message: `The file is ${declared} bytes; the limit is ${max}.` };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, code: "IMAGE_TOO_LARGE", message: `The file is larger than the ${max}-byte limit.` };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    bytes.set(c, o);
    o += c.length;
  }
  return { ok: true, bytes };
}
