// Shared UTF-16 surrogate and control-character validators used across models
// and controllers so Postgres never sees NUL bytes, C0/C1 controls, or lone
// UTF-16 surrogates.

function isControlCharCode(code: number): boolean {
  return code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f);
}

// UTF-16 surrogate halves never appear alone in valid text: a high surrogate
// must be followed by a low surrogate, and a low surrogate must follow one.
export function isLoneSurrogateAt(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
    return next < 0xdc00 || next > 0xdfff;
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = index > 0 ? value.charCodeAt(index - 1) : 0;
    return prev < 0xd800 || prev > 0xdbff;
  }
  return false;
}

export function containsLoneSurrogate(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    if (isLoneSurrogateAt(value, index)) {
      return true;
    }
    index += 1;
  }
  return false;
}

export function containsForbiddenCharacter(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (isControlCharCode(code) || isLoneSurrogateAt(value, index)) {
      return true;
    }
    index += 1;
  }
  return false;
}

export function containsForbiddenUsernameCharacter(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    const isZeroWidth = (code >= 0x200b && code <= 0x200d) || code === 0xfeff;
    if (isControlCharCode(code) || isZeroWidth || isLoneSurrogateAt(value, index)) {
      return true;
    }
    index += 1;
  }
  return false;
}

// Multi-line descriptions may contain standard newlines and tabs, while NUL,
// other C0 controls, DEL, C1 controls, and lone UTF-16 surrogates are blocked.
export function containsForbiddenDescriptionCharacter(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    const isAllowedWhitespace = code === 0x09 || code === 0x0a || code === 0x0d;
    const isControl =
      (code <= 0x1f && !isAllowedWhitespace) || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    if (isControl || isLoneSurrogateAt(value, index)) {
      return true;
    }
    index += 1;
  }
  return false;
}
