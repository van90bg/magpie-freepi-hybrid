// Presentation-only removal of free-pi's in-band promo banner.
//
// The upstream appends an "Using free-pi from another tool?" promo to
// completions, wrapped in invisible separators: U+2063 U+2060 at the start and
// U+2060 U+2063 at the end. The official CLI renders that span as an ad banner;
// a relay that forwards `content` verbatim leaks it into the answer. Strip the
// marked span on the response side, including when a marker is split across
// streaming deltas or transport chunks. This module never rewrites the
// conversation history sent back upstream.

export const BANNER_START = "\u2063\u2060";
export const BANNER_END = "\u2060\u2063";

const START_HEAD = "\u2063";
const END_HEAD = "\u2060";
const TEXT_FIELDS = ["content", "reasoning_content"];

// A stateful stripper for one text stream. `push` takes the next decoded string
// and returns what may be released; `flush` releases or drops the tail. A
// marker may be split across calls, so a trailing marker half is carried.
export function createBannerStripper() {
  let inBanner = false;
  let carry = "";

  return {
    push(input) {
      let s = carry + (typeof input === "string" ? input : "");
      carry = "";
      let out = "";
      let i = 0;
      while (i < s.length) {
        if (!inBanner) {
          const at = s.indexOf(START_HEAD, i);
          if (at === -1) {
            out += s.slice(i);
            break;
          }
          out += s.slice(i, at);
          if (at + 1 >= s.length) {
            carry = START_HEAD;
            break;
          }
          if (s[at + 1] === END_HEAD) {
            inBanner = true;
            i = at + 2;
          } else {
            out += START_HEAD;
            i = at + 1;
          }
        } else {
          const at = s.indexOf(END_HEAD, i);
          if (at === -1) break;
          if (at + 1 >= s.length) {
            carry = END_HEAD;
            break;
          }
          if (s[at + 1] === START_HEAD) {
            inBanner = false;
            i = at + 2;
          } else {
            i = at + 1;
          }
        }
      }
      return out;
    },
    flush({ keepCarry = true } = {}) {
      const out = inBanner ? "" : keepCarry ? carry : "";
      carry = "";
      inBanner = false;
      return out;
    },
  };
}

export function stripBanner(text) {
  if (typeof text !== "string" || !text) return text;
  const stripper = createBannerStripper();
  return stripper.push(text) + stripper.flush();
}

// Strip the promo from a chat.completion body (non-streaming JSON).
export function stripBannerFromCompletion(body) {
  if (!body || !Array.isArray(body.choices)) return body;
  for (const choice of body.choices) {
    if (!choice || typeof choice !== "object") continue;
    for (const holder of [choice.message, choice.delta]) {
      if (!holder || typeof holder !== "object") continue;
      for (const field of TEXT_FIELDS) {
        if (typeof holder[field] === "string") holder[field] = stripBanner(holder[field]);
      }
    }
    if (typeof choice.text === "string") choice.text = stripBanner(choice.text);
  }
  return body;
}

// Strip the promo from a text/event-stream body. Each `data:` event is parsed
// as JSON so a marker may span two deltas; non-JSON lines pass through. Lines
// that do not contain a marker are forwarded byte-for-byte.
export function bannerFilteredSse(body) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const strippers = new Map();
  let buffer = "";

  const stripperFor = (key) => {
    let stripper = strippers.get(key);
    if (!stripper) {
      stripper = createBannerStripper();
      strippers.set(key, stripper);
    }
    return stripper;
  };

  const filterLine = (raw) => {
    if (!raw.startsWith("data:")) return raw;
    const cr = raw.endsWith("\r") ? "\r" : "";
    const line = cr ? raw.slice(0, -1) : raw;
    const payload = line.slice(5).trimStart();
    if (!payload || payload === "[DONE]") return raw;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      return raw;
    }
    if (!obj || !Array.isArray(obj.choices)) return raw;

    let changed = false;
    for (const choice of obj.choices) {
      if (!choice || typeof choice !== "object") continue;
      const index = choice.index ?? 0;
      for (const holderName of ["delta", "message"]) {
        const holder = choice[holderName];
        if (!holder || typeof holder !== "object") continue;
        for (const field of TEXT_FIELDS) {
          const value = holder[field];
          if (typeof value !== "string") continue;
          const next = stripperFor(`${index}:${holderName}:${field}`).push(value);
          if (next !== value) changed = true;
          holder[field] = next;
        }
      }
      if (typeof choice.text === "string") {
        const next = stripperFor(`${index}:text`).push(choice.text);
        if (next !== choice.text) changed = true;
        choice.text = next;
      }
    }
    return changed ? `data: ${JSON.stringify(obj)}${cr}` : raw;
  };

  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const raw = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          controller.enqueue(encoder.encode(`${filterLine(raw)}\n`));
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) controller.enqueue(encoder.encode(filterLine(buffer)));
        // A partial marker at EOF is still the banner's tail, never an answer.
        for (const stripper of strippers.values()) stripper.flush({ keepCarry: false });
      },
    }),
  );
}

// Wrap a successful upstream response so the client never sees the promo.
// Non-success responses and non-JSON/SSE bodies pass through untouched.
export async function stripBannerFromResponse(response) {
  if (!response?.ok || response.status === 204 || response.status === 205 || response.status === 304) {
    return response;
  }
  const type = (response.headers.get("content-type") || "").toLowerCase();

  if (type.includes("text/event-stream") && response.body) {
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding"); // fetch already decoded the body
    return new Response(bannerFilteredSse(response.body), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (type.includes("application/json")) {
    const text = await response.text();
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding"); // fetch already decoded the body
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return new Response(text, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    stripBannerFromCompletion(body);
    return new Response(JSON.stringify(body), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  return response;
}
