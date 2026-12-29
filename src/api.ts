// SPDX-FileCopyrightText: 2026 Kaede Akino
// SPDX-License-Identifier: AGPL-3.0-or-later

import { type CallContext, serviceStatus } from "./call.js";
import { EAPI, EAPI_KEY, EAPI_UA, SITE, UA } from "./constants.js";
import type { ApiStatus } from "./service-types.js";
import { cookieHeader, load, save, session, storeCookies } from "./session.js";
import type { Params } from "./types.js";
import { check, fail, tr } from "./utils.js";
import { encodeFields, encodeWeapi } from "./weapi.js";

export async function request<T>(
  url: string,
  options: RequestInit,
  generation = session.epoch,
  timeoutMs = 20000,
  call?: CallContext,
  decode: (raw: string) => unknown = parseResponse,
): Promise<T> {
  const controller = new AbortController();
  call?.assertCurrent();
  const abort = () => controller.abort();
  call?.signal.addEventListener("abort", abort);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    abort();
  }, timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, redirect: "error" });
    call?.assertCurrent();
    if (call && !response.ok) serviceStatus(response.status, []);
    if (!response.ok)
      throw fail(
        "",
        tr("NetEase request failed (HTTP {status})", { status: response.status }),
        response.status === 429 || response.status >= 500,
      );
    const raw = await response.text();
    call?.assertCurrent();
    const result = decode(raw) as T;
    if (!call) storeCookies(response.headers, generation);
    return result;
  } catch (error) {
    if (!call) throw error;
    call.assertCurrent();
    if (timedOut) throw fail("timeout", "NetEase request timed out", true);
    if ((error as { serviceCode?: number })?.serviceCode !== undefined) throw error;
    throw fail("", "NetEase request failed", true);
  } finally {
    call?.signal.removeEventListener("abort", abort);
    clearTimeout(timeout);
  }
}

export async function web<T = object>(
  path: string,
  data: Params = {},
  method = "GET",
  options: { cookie?: string; generation?: number; timeout?: number; call?: CallContext } = {},
) {
  const params = new URLSearchParams(Object.entries(data).map(([k, v]) => [k, String(v)]));
  const query = params.toString();
  const result = await request<ApiStatus & T>(
    SITE + path + (method === "GET" && query ? `?${query}` : ""),
    {
      method,
      headers: {
        "User-Agent": UA,
        Referer: `${SITE}/`,
        Cookie: options.cookie ?? cookieHeader(options.call?.cookies),
        ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(method === "POST" ? { body: query } : {}),
    },
    options.generation ?? session.epoch,
    options.timeout,
    options.call,
    path === "/api/v6/playlist/detail" ? parseSongData : undefined,
  );
  return check(result, path);
}

export async function weapi<T = object>(
  path: string,
  data: Params,
  allowed = [200],
  call?: CallContext,
  numericKeys: string[] = [],
) {
  const cookies = call?.cookies ?? load("cookies", {});
  const csrf = cookies.__csrf || "";
  const result = await request<ApiStatus & T>(
    `${SITE}${path.replace(/^\/api\//, "/weapi/")}?csrf_token=${encodeURIComponent(csrf)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": UA,
        Origin: SITE,
        Referer: `${SITE}/`,
        Cookie: cookieHeader(cookies),
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.5",
      },
      body: new URLSearchParams(encodeWeapi({ ...data, csrf_token: csrf }, numericKeys)).toString(),
    },
    session.epoch,
    undefined,
    call,
  );
  if (call) {
    serviceStatus(result?.code, allowed);
    return result;
  }
  return check(result, path, allowed);
}

export function deviceID() {
  let device = load("device", "");
  if (!device) {
    // This is a stable client identifier, not a credential.
    device = Array.from({ length: 52 }, () => Math.floor(Math.random() * 16).toString(16))
      .join("")
      .toUpperCase();
    save("device", device);
  }
  return device;
}

export async function eapi<T = object>(
  path: string,
  data: Params = {},
  allowed = [200],
  call?: CallContext,
  numericKeys: string[] = [],
  rawStatus = false,
) {
  const cookies = call?.cookies ?? load("cookies", {});
  const header: Record<string, string> = {
    osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
    deviceId: deviceID(),
    os: "pc",
    appver: "3.1.17.204416",
    versioncode: "140",
    mobilename: "",
    buildver: String(Math.floor(Date.now() / 1000)),
    resolution: "1920x1080",
    channel: "netease",
    requestId: `${Date.now()}_${String(Math.floor(Math.random() * 1000)).padStart(4, "0")}`,
    __csrf: cookies.__csrf || "",
  };
  for (const key of ["MUSIC_U", "NMTID"]) if (cookies[key]) header[key] = cookies[key];
  const text = encodeFields({ ...data, header, e_r: false }, numericKeys);
  const digest = host.crypto.md5(`nobody${path}use${text}md5forencrypt`);
  const plain = `${path}-36cd479b6b5-${text}-36cd479b6b5-${digest}`;
  const params = host.crypto.aesEcbEncrypt(EAPI_KEY, plain).toUpperCase();
  const result = await request<ApiStatus & T>(
    EAPI + path.replace(/^\/api\//, "/eapi/"),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": EAPI_UA,
        Cookie: Object.entries(header)
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
          .join("; "),
      },
      body: new URLSearchParams({ params }).toString(),
    },
    session.epoch,
    undefined,
    call,
    path === "/api/v3/song/detail" ? parseSongData : undefined,
  );
  if (rawStatus) return result;
  if (call) {
    serviceStatus(result?.code, allowed);
    return result;
  }
  return check(result, path, allowed);
}

const CHAR_SPACE = 32;
const CHAR_QUOTE = 34;
const CHAR_COMMA = 44;
const CHAR_BACKSLASH = 92;
const CHAR_LBRACE = 123;

function hasOddPrecedingBackslashes(src: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && src.charCodeAt(i) === CHAR_BACKSLASH; i--) count++;
  return (count & 1) === 1;
}

function isObjectFieldKeyBeforeColon(src: string, colonOffset: number): boolean {
  let closeQuote = colonOffset - 1;
  while (closeQuote >= 0 && src.charCodeAt(closeQuote) <= CHAR_SPACE) closeQuote--;
  if (closeQuote < 1 || src.charCodeAt(closeQuote) !== CHAR_QUOTE) return false;
  if (hasOddPrecedingBackslashes(src, closeQuote)) return false;

  let openQuote = closeQuote - 1;
  while (openQuote >= 0) {
    const c = src.charCodeAt(openQuote);
    if (c === CHAR_QUOTE) break;
    const isWordOrEscape =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 95 ||
      c === CHAR_BACKSLASH;
    if (!isWordOrEscape) return false;
    openQuote--;
  }
  if (openQuote < 0 || openQuote === closeQuote - 1) return false;
  if (hasOddPrecedingBackslashes(src, openQuote)) return false;

  let beforeKey = openQuote - 1;
  while (beforeKey >= 0 && src.charCodeAt(beforeKey) <= CHAR_SPACE) beforeKey--;
  if (beforeKey < 0) return false;
  const delim = src.charCodeAt(beforeKey);
  return delim === CHAR_LBRACE || delim === CHAR_COMMA;
}

// These two replies carry IDs in object fields. The models convert safe IDs
// to strings themselves. Quote only long integers before JSON.parse can round
// them. Prefer the host's native byte-level scanner when available, falling
// back to a targeted JS pass in older hosts and Node tests.
function parseSongData(text: string): unknown {
  if (typeof host.parseJSON === "function") return host.parseJSON(text);
  const quoted = text.replace(
    /(:\s*)(-?\d{16,})(\s*[,}])/g,
    (full, pre: string, num: string, post: string, offset: number, src: string) => {
      if (!isObjectFieldKeyBeforeColon(src, offset)) return full;
      return pre + '"' + num + '"' + post;
    },
  );
  return JSON.parse(quoted);
}

// Tokenize strings as a unit so digits inside escaped lyrics or embedded JSON are untouched.
// Remember the containing key for arrays of bare IDs as well.
export function parseResponse(text: string): unknown {
  const keys: string[] = [];
  let key = "";
  return JSON.parse(
    text.replace(/"(?:\\.|[^"\\])*"\s*:?|[{}[\],]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) => {
      if (token.startsWith('"')) {
        if (token.endsWith(":")) key = JSON.parse(token.slice(0, -1));
      } else if (token === "[" || token === "{") {
        keys.push(token === "[" ? key : "");
        key = keys[keys.length - 1];
      } else if (token === "]" || token === "}") keys.pop();
      else if (token === ",") key = keys[keys.length - 1] || "";
      else if (/^-?\d+$/.test(token) && (/ids?$/i.test(key) || token.length >= 16))
        return '"' + token + '"';
      return token;
    }),
  );
}
